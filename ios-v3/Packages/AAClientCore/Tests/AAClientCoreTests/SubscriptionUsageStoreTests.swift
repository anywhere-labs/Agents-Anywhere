import Foundation
import Testing
@testable import AAClientCore

private final class MemoryUsagePersistence: SubscriptionUsagePersisting, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: PersistedSubscriptionUsage] = [:]

    func loadSubscriptionUsageMap() -> [String: PersistedSubscriptionUsage] {
        lock.withLock { storage }
    }

    func saveSubscriptionUsageMap(_ map: [String: PersistedSubscriptionUsage]) {
        lock.withLock { storage = map }
    }
}

private final class CallRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(deviceID: String, agentID: String, refresh: Bool)] = []

    func record(deviceID: String, agentID: String, refresh: Bool) {
        lock.withLock { calls.append((deviceID, agentID, refresh)) }
    }

    func snapshot() -> [(deviceID: String, agentID: String, refresh: Bool)] {
        lock.withLock { calls }
    }
}

@Suite("SubscriptionUsageStore (PR #1060 parity)")
struct SubscriptionUsageStoreTests {
    private func makeOKUsage(
        plan: String = "Max 20x",
        percent: Double = 28,
        queriedAtSeconds: TimeInterval
    ) -> SubscriptionUsageResponse.Usage {
        .init(
            status: "ok",
            plan: plan,
            windows: [
                .init(name: "five_hour", usedPercent: percent, resetsAt: nil),
                .init(name: "seven_day", usedPercent: 63, resetsAt: nil),
            ],
            queriedAt: queriedAtSeconds * 1000.0
        )
    }

    @Test("Cold-start hydrates persisted ok snapshot at 0ms, syncs fresh device cache with 0 refresh:true calls, and enforces 10m TTL")
    @MainActor
    func warmPersistenceAndFreshDeviceCache() async {
        let persistence = MemoryUsagePersistence()
        var clock: TimeInterval = 1_750_000_000
        let cachedQueriedAt = clock - 3 * 60 // 3 minutes old (< 10m TTL)

        // Pre-seed disk persistence from a previous launch.
        persistence.saveSubscriptionUsageMap([
            "dev-1:claude": PersistedSubscriptionUsage(
                usage: makeOKUsage(percent: 24, queriedAtSeconds: cachedQueriedAt),
                savedAt: cachedQueriedAt
            ),
        ])

        let store = SubscriptionUsageStore(ownerScope: Scope.root("test-usage"), clock: FakeClockService(), persistence: persistence)
        store.nowProvider = { clock }

        // 0ms instant warm preload before any RPC.
        let initial = store.entry(deviceID: "dev-1", agentID: "claude")
        #expect(initial.hasValidUsage)
        #expect(initial.cached == true)
        #expect(initial.fetchedAt == 0)
        #expect(initial.freshness(now: clock) == .cached)
        #expect(store.webLocalStorageSeedJSON()?.contains("dev-1:claude") == true)

        // First load sends ONE refresh:false sync; device returns fresh cached snapshot (< 10m) => NEVER calls refresh:true.
        let recorder = CallRecorder()
        let task1 = store.load(deviceID: "dev-1", agentID: "claude", force: false) { devID, agID, refresh in
            recorder.record(deviceID: devID, agentID: agID, refresh: refresh)
            return SubscriptionUsageResponse(
                agentID: agID,
                supported: true,
                cached: true,
                usage: makeOKUsage(percent: 24, queriedAtSeconds: cachedQueriedAt)
            )
        }
        await task1.value
        #expect(recorder.snapshot().count == 1)
        #expect(recorder.snapshot().first?.refresh == false)

        let afterSync = store.entry(deviceID: "dev-1", agentID: "claude")
        #expect(afterSync.loading == false)
        #expect(afterSync.cached == true)
        #expect(afterSync.fetchedAt == clock)
        #expect(afterSync.liveAt == 0)
        #expect(afterSync.freshness(now: clock) == .cached)

        // Repeat open within 10 minutes: 0 RPCs!
        clock += 5 * 60
        let task2 = store.load(deviceID: "dev-1", agentID: "claude", force: false) { devID, agID, refresh in
            recorder.record(deviceID: devID, agentID: agID, refresh: refresh)
            return SubscriptionUsageResponse(agentID: agID, supported: true, cached: true, usage: nil)
        }
        await task2.value
        #expect(recorder.snapshot().count == 1)
    }

    @Test("Stale device cache triggers SWR refresh:true, transitions Cached -> Live -> Cached after 60s by client clock")
    @MainActor
    func staleDeviceCacheSWRAndLiveAging() async {
        let persistence = MemoryUsagePersistence()
        let clock: TimeInterval = 1_750_000_000
        let staleQueriedAt = clock - 12 * 60 // 12 minutes old (>= 10m TTL)

        let store = SubscriptionUsageStore(ownerScope: Scope.root("test-usage"), clock: FakeClockService(), persistence: persistence)
        store.nowProvider = { clock }

        let recorder = CallRecorder()
        let swrTask = store.load(deviceID: "dev-1", agentID: "claude", force: false) { devID, agID, refresh in
            recorder.record(deviceID: devID, agentID: agID, refresh: refresh)
            if !refresh {
                return SubscriptionUsageResponse(
                    agentID: agID,
                    supported: true,
                    cached: true,
                    usage: makeOKUsage(percent: 24, queriedAtSeconds: staleQueriedAt)
                )
            }
            return SubscriptionUsageResponse(
                agentID: agID,
                supported: true,
                cached: false,
                usage: makeOKUsage(percent: 31, queriedAtSeconds: clock - 300) // skewed remote clock!
            )
        }
        await swrTask.value

        let calls = recorder.snapshot()
        #expect(calls.count == 2)
        #expect(calls[0].refresh == false)
        #expect(calls[1].refresh == true)

        let liveEntry = store.entry(deviceID: "dev-1", agentID: "claude")
        #expect(liveEntry.loading == false)
        #expect(liveEntry.cached == false)
        #expect(liveEntry.usage?.windows.first?.usedPercent == 31)
        #expect(liveEntry.liveAt == clock)
        // Even with 5-minute remote clock skew on queried_at, client clock `liveAt` classifies as Live for 60s.
        #expect(liveEntry.freshness(now: clock + 59) == .live)
        // Natural aging past 60s transitions to Cached automatically.
        #expect(liveEntry.freshness(now: clock + 60) == .cached)
    }

    @Test("Refresh errors preserve valid cached snapshot, cold-start errors are never cached, and invalidate clears disk + memory")
    @MainActor
    func errorPreservationAndInvalidation() async {
        let persistence = MemoryUsagePersistence()
        let clock: TimeInterval = 1_750_000_000
        let store = SubscriptionUsageStore(ownerScope: Scope.root("test-usage"), clock: FakeClockService(), persistence: persistence)
        store.nowProvider = { clock }

        // 1. Cold-start error is never cached (fetchedAt stays 0 so next open retries).
        let recorder = CallRecorder()
        let failCold = store.load(deviceID: "dev-1", agentID: "codex", force: false) { devID, agID, refresh in
            recorder.record(deviceID: devID, agentID: agID, refresh: refresh)
            return SubscriptionUsageResponse(
                agentID: agID,
                supported: true,
                cached: false,
                usage: .init(status: "error", windows: [], error: "upstream 503", queriedAt: clock * 1000)
            )
        }
        await failCold.value
        #expect(store.entry(deviceID: "dev-1", agentID: "codex").fetchedAt == 0)
        #expect(persistence.loadSubscriptionUsageMap()["dev-1:codex"] == nil)

        // 2. Subsequent valid load succeeds and persists.
        let okTask = store.load(deviceID: "dev-1", agentID: "codex", force: false) { devID, agID, refresh in
            recorder.record(deviceID: devID, agentID: agID, refresh: refresh)
            return SubscriptionUsageResponse(
                agentID: agID,
                supported: true,
                cached: false,
                usage: makeOKUsage(percent: 45, queriedAtSeconds: clock)
            )
        }
        await okTask.value
        #expect(recorder.snapshot().count == 2)
        #expect(persistence.loadSubscriptionUsageMap()["dev-1:codex"]?.usage.windows.first?.usedPercent == 45)

        // 3. Forced manual refresh fails -> MUST preserve existing valid cached snapshot (45%)!
        struct Boom: Error {}
        let failRefresh = store.load(deviceID: "dev-1", agentID: "codex", force: true) { _, _, _ in
            throw Boom()
        }
        await failRefresh.value
        let preserved = store.entry(deviceID: "dev-1", agentID: "codex")
        #expect(preserved.hasValidUsage)
        #expect(preserved.usage?.windows.first?.usedPercent == 45)
        #expect(preserved.error != nil)
        #expect(preserved.loading == false)

        // 4. Non-ok status (signed_out) removes persisted ok snapshot.
        let signedOutTask = store.load(deviceID: "dev-1", agentID: "codex", force: true) { _, agID, _ in
            SubscriptionUsageResponse(
                agentID: agID,
                supported: true,
                cached: false,
                usage: .init(status: "signed_out", windows: [], queriedAt: clock * 1000)
            )
        }
        await signedOutTask.value
        #expect(store.entry(deviceID: "dev-1", agentID: "codex").usage?.status == "signed_out")
        #expect(persistence.loadSubscriptionUsageMap()["dev-1:codex"] == nil)

        // 5. Invalidate clears memory & disk cleanly.
        store.invalidate(deviceID: "dev-1", agentID: "codex")
        #expect(store.entry(deviceID: "dev-1", agentID: "codex") == .empty)
    }

    @Test("Concurrent non-forced loads deduplicate into a single RPC and formatAge matches compact Chinese buckets")
    @MainActor
    func concurrentDeduplicationAndFormatting() async {
        let store = SubscriptionUsageStore(ownerScope: Scope.root("test-usage-dedup"), clock: FakeClockService())
        let clock: TimeInterval = 1_750_000_000
        store.nowProvider = { clock }

        let recorder = CallRecorder()
        let t1 = store.load(deviceID: "dev-1", agentID: "claude", force: false) { devID, agID, refresh in
            recorder.record(deviceID: devID, agentID: agID, refresh: refresh)
            try? await Task.sleep(for: .milliseconds(30))
            return SubscriptionUsageResponse(
                agentID: agID,
                supported: true,
                cached: false,
                usage: makeOKUsage(percent: 18, queriedAtSeconds: clock)
            )
        }
        let t2 = store.load(deviceID: "dev-1", agentID: "claude", force: false) { devID, agID, refresh in
            recorder.record(deviceID: devID, agentID: agID, refresh: refresh)
            return SubscriptionUsageResponse(agentID: agID, supported: true, cached: false, usage: nil)
        }
        await t1.value
        await t2.value
        #expect(recorder.snapshot().count == 1)

        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 20) * 1000, nowSeconds: clock) == "刚刚")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 59) * 1000, nowSeconds: clock) == "刚刚")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 60) * 1000, nowSeconds: clock) == "1分钟前")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 8 * 60) * 1000, nowSeconds: clock) == "8分钟前")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 59 * 60) * 1000, nowSeconds: clock) == "59分钟前")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 3 * 3600) * 1000, nowSeconds: clock) == "3小时前")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 47 * 3600) * 1000, nowSeconds: clock) == "47小时前")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 48 * 3600) * 1000, nowSeconds: clock) == "2天前")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 3 * 86400) * 1000, nowSeconds: clock) == "3天前")

        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 20) * 1000, nowSeconds: clock, locale: "en") == "Just now")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 3 * 60) * 1000, nowSeconds: clock, locale: "en") == "3m ago")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 2 * 3600) * 1000, nowSeconds: clock, locale: "en") == "2h ago")
        #expect(SubscriptionUsageLogic.formatAge(queriedAtMs: (clock - 48 * 3600) * 1000, nowSeconds: clock, locale: "en") == "2d ago")
    }
}
