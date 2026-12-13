import { afterEach, describe, expect, it, vi } from "vitest"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SubscriptionUsage } from "@/lib/types/v3"
import {
  formatUsageAge,
  getUsageFreshness,
  subscriptionUsageCache,
  USAGE_CACHE_TTL_MS,
  USAGE_LIVE_WINDOW_MS,
} from "@/lib/workbench/subscription-usage"

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeManager(
  impl: (device: unknown, agentId: string, refresh?: boolean) => Promise<SubscriptionUsage>
): DeviceTunnelManager {
  return {
    subscriptionUsage: vi.fn(impl),
  } as unknown as DeviceTunnelManager
}

function installMemoryLocalStorage() {
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size
    },
  }
  vi.stubGlobal("window", { localStorage: storage })
  return { store, storage }
}

const device = { id: "dev-1", mode_hint: "normal" as const, presence: "online" as const }

afterEach(() => {
  vi.unstubAllGlobals()
  subscriptionUsageCache.resetPersistedForTests()
})

describe("SubscriptionUsageCache", () => {
  it("runs detached across caller abandonment, deduplicates concurrent loads, and serves 10m cache without RPC", async () => {
    const first = createDeferred<SubscriptionUsage>()
    const manager = makeManager(() => first.promise)

    const p1 = subscriptionUsageCache.load(manager, device, "claude", false)
    const p2 = subscriptionUsageCache.load(manager, device, "claude", false)
    expect(p1).toBe(p2)
    expect(manager.subscriptionUsage).toHaveBeenCalledTimes(1)
    expect(subscriptionUsageCache.get(manager, device.id, "claude").loading).toBe(true)

    const now = Date.now()
    first.resolve({
      status: "ok",
      plan: "Max 20x",
      windows: [{ name: "five_hour", used_percent: 24 }],
      queried_at: now,
      cached: false,
    })
    await p1

    const entry = subscriptionUsageCache.get(manager, device.id, "claude")
    expect(entry.loading).toBe(false)
    expect(entry.error).toBeNull()
    expect(entry.usage?.windows[0]?.used_percent).toBe(24)
    expect(getUsageFreshness(entry, entry.liveAt)).toBe("live")
    expect(getUsageFreshness(entry, entry.liveAt + USAGE_LIVE_WINDOW_MS)).toBe("cached")

    // Within 10m TTL, subsequent non-forced load returns immediately from cache without RPC.
    await subscriptionUsageCache.load(manager, device, "claude", false)
    expect(manager.subscriptionUsage).toHaveBeenCalledTimes(1)
  })

  it("stops at fresh device cache (< 10m) without triggering a slow refresh=true RPC and marks it cached", async () => {
    const now = Date.now()
    const manager = makeManager(() =>
      Promise.resolve({
        status: "ok",
        plan: "Max 20x",
        windows: [{ name: "five_hour", used_percent: 19 }],
        queried_at: now - 3 * 60_000, // 3 minutes old (fresh!)
        cached: true,
      })
    )

    await subscriptionUsageCache.load(manager, device, "claude", false)
    expect(manager.subscriptionUsage).toHaveBeenCalledTimes(1)
    expect(manager.subscriptionUsage).toHaveBeenCalledWith(device, "claude", false)

    const entry = subscriptionUsageCache.get(manager, device.id, "claude")
    expect(entry.loading).toBe(false)
    expect(entry.usage?.windows[0]?.used_percent).toBe(19)
    expect(getUsageFreshness(entry, Date.now())).toBe("cached")
  })

  it("displays stale device-cached data (>= 10m) immediately while joining background refresh=true", async () => {
    const now = Date.now()
    const freshDeferred = createDeferred<SubscriptionUsage>()
    const manager = makeManager((_dev, _agent, refresh) => {
      if (!refresh) {
        return Promise.resolve({
          status: "ok",
          plan: "Pro 200",
          windows: [{ name: "five_hour", used_percent: 15 }],
          queried_at: now - USAGE_CACHE_TTL_MS - 60_000, // 11 minutes old (stale!)
          cached: true,
        })
      }
      return freshDeferred.promise
    })

    const loadPromise = subscriptionUsageCache.load(manager, device, "codex", false)
    await Promise.resolve()
    await Promise.resolve()

    const mid = subscriptionUsageCache.get(manager, device.id, "codex")
    expect(mid.usage?.windows[0]?.used_percent).toBe(15)
    expect(mid.loading).toBe(true)
    expect(mid.error).toBeNull()
    expect(getUsageFreshness(mid, Date.now())).toBe("cached")
    expect(manager.subscriptionUsage).toHaveBeenCalledTimes(2)
    expect(manager.subscriptionUsage).toHaveBeenNthCalledWith(1, device, "codex", false)
    expect(manager.subscriptionUsage).toHaveBeenNthCalledWith(2, device, "codex", true)

    // Clicking manual refresh while background refresh=true is already in flight joins it cleanly.
    const manual = subscriptionUsageCache.load(manager, device, "codex", true)
    expect(manual).toBe(loadPromise)
    expect(manager.subscriptionUsage).toHaveBeenCalledTimes(2)

    freshDeferred.resolve({
      status: "ok",
      plan: "Pro 200",
      windows: [{ name: "five_hour", used_percent: 38 }],
      queried_at: Date.now(),
      cached: false,
    })
    await loadPromise

    const done = subscriptionUsageCache.get(manager, device.id, "codex")
    expect(done.loading).toBe(false)
    expect(done.error).toBeNull()
    expect(done.usage?.windows[0]?.used_percent).toBe(38)
    expect(getUsageFreshness(done, done.liveAt)).toBe("live")
  })

  it("hydrates last valid snapshot from localStorage as cached across reloads and clears it on invalidate", async () => {
    installMemoryLocalStorage()
    const now = Date.now()
    const manager1 = makeManager(() =>
      Promise.resolve({
        status: "ok",
        plan: "Ultra",
        windows: [{ name: "gemini-5h", used_percent: 44 }],
        queried_at: now,
        cached: false,
      })
    )

    await subscriptionUsageCache.load(manager1, device, "antigravity", false)
    expect(getUsageFreshness(subscriptionUsageCache.get(manager1, device.id, "antigravity"), now)).toBe("live")

    // Simulate reload: new tunnel manager + fresh persisted mirror.
    subscriptionUsageCache.resetPersistedForTests()
    const manager2 = makeManager(() => new Promise(() => {}))
    const hydrated = subscriptionUsageCache.get(manager2, device.id, "antigravity")
    expect(hydrated.usage?.windows[0]?.used_percent).toBe(44)
    expect(hydrated.usage?.cached).toBe(true)
    expect(getUsageFreshness(hydrated, now)).toBe("cached")

    // Invalidating clears both in-memory and localStorage warm snapshots.
    subscriptionUsageCache.invalidate(manager2, device.id, "antigravity")
    subscriptionUsageCache.resetPersistedForTests()
    expect(subscriptionUsageCache.get(manager2, device.id, "antigravity").usage).toBeNull()
  })

  it("preserves valid stale device cache when background refresh fails, and does not cache cold errors", async () => {
    const now = Date.now()
    const manager = makeManager((_dev, agentId, refresh) => {
      if (agentId === "antigravity") {
        if (!refresh) {
          return Promise.resolve({
            status: "ok",
            plan: "Ultra",
            windows: [{ name: "gemini-5h", used_percent: 30 }],
            queried_at: now - USAGE_CACHE_TTL_MS - 120_000,
            cached: true,
          })
        }
        return Promise.reject(new Error("upstream timeout"))
      }
      return Promise.resolve({
        status: "error",
        windows: [],
        error: "HTTP 503",
        queried_at: now,
        cached: false,
      })
    })

    await subscriptionUsageCache.load(manager, device, "antigravity", false)
    const agy = subscriptionUsageCache.get(manager, device.id, "antigravity")
    expect(agy.loading).toBe(false)
    expect(agy.error).toBeNull()
    expect(agy.usage?.windows[0]?.used_percent).toBe(30)
    expect(agy.fetchedAt).toBe(0)
    expect(getUsageFreshness(agy, now)).toBe("cached")

    // Cold error should not be cached: next non-forced load retries immediately.
    await subscriptionUsageCache.load(manager, device, "claude", false)
    expect(subscriptionUsageCache.get(manager, device.id, "claude").usage?.status).toBe("error")
    expect(subscriptionUsageCache.get(manager, device.id, "claude").fetchedAt).toBe(0)
    await subscriptionUsageCache.load(manager, device, "claude", false)
    expect(
      (manager.subscriptionUsage as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[1] === "claude").length
    ).toBe(2)
  })

  it("formats compact relative ages safely including slight forward clock skew", () => {
    const now = 1_750_000_000_000
    expect(formatUsageAge(now + 15_000, now, "zh-CN", "刚刚")).toBe("刚刚")
    expect(formatUsageAge(now - 30_000, now, "zh-CN", "刚刚")).toBe("刚刚")
    expect(formatUsageAge(now - 8 * 60_000, now, "zh-CN", "刚刚")).toBe("8分钟前")
    expect(formatUsageAge(now - 8 * 60_000, now, "en", "Just now")).toBe("8m ago")
    expect(formatUsageAge(now - 2 * 3_600_000, now, "en", "Just now")).toBe("2h ago")
  })
})
