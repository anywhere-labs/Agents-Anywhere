import { describe, expect, it, vi } from "vitest"

import type { DesktopStateSnapshot } from "@/lib/platform/desktop"
import { bindRadarActions, radarStorageKey, radarVisitHref, RadarStore } from "@/lib/radar/controller"
import { projectRadar, radarKey, type Source, type Team } from "@/lib/radar/model"

function source(status: Source["status"], updated = 100, deviceId = "device", sessionId = "session", unread = status === "unread"): Source {
  return { key: radarKey(deviceId, sessionId), deviceId, sessionId, title: "Test conversation", device: "Test machine", project: "Test project", status, unread, updated }
}

const basic = source("idle")
const team = (phase: Team["members"][number]["phase"]): Team => ({ known: true, members: [{ id: "member", name: "Member", phase }] })

function memoryStorage() {
  const entries = new Map<string, string>()
  return {
    getItem: vi.fn((key: string) => entries.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { entries.set(key, value) }),
  }
}

function setup(watchSources: Source[] = [basic], swarm = false) {
  const storage = memoryStorage()
  const store = new RadarStore("test", () => storage)
  store.changePrefs((prefs) => ({ ...prefs, watches: watchSources.map(({ key }) => ({ key })), swarm }))
  const generation = {}
  const observe = (sources: Source[], teams: Record<string, Team> = {}, manager: object | null = generation) => {
    const { prefs } = store.getSnapshot()
    const inputs = { ...prefs, watches: prefs.watches.map(({ key, readAt }) => ({ key, readAt })) }
    store.observe(projectRadar(sources, inputs, teams), sources, prefs.swarm, manager)
    return store.getSnapshot().alerts
  }
  return { store, storage, observe }
}

describe("radar controller storage and actions", () => {
  it("syncs ordinary workbench reads locally without settling running workers or swallowing later results", () => {
    const result = source("unread", 101)
    const other = source("unread", 101, "other")
    const { store, observe } = setup([result, other], true)
    observe([basic, source("idle", 100, "other")])
    expect(observe([result, other])).toHaveLength(2)
    const project = (s: Source, phase: "running" | "completed") =>
      projectRadar([s, other], store.getSnapshot().prefs, { [s.key]: team(phase) }).find(i => i.key === s.key)!
    const { actions, mark, push } = actionHarness(store, project(result, "running"), result)
    actions.acknowledgeRead(result.deviceId, result.sessionId)
    expect(store.getSnapshot().alerts.map(a => a.key)).toEqual([other.key])
    expect(project(result, "running")).toMatchObject({ status: "running", active: 1, unread: false })
    expect(project(result, "completed")).toMatchObject({ status: "idle", active: 0, unread: false })
    expect(project(source("unread", 102), "completed").status).toBe("unread")
    expect(mark).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it("persists only current account/profile intent and keeps reconnect/restart metadata out of keys", () => {
    const alice = { accountId: "alice", serverUrl: "https://aa.test" }
    const bob = { ...alice, accountId: "bob" }
    const desktop = (profile: string | null, instanceNonce = "first", dataDir = "synthetic-test-A", localId = "machine") => ({
      dataDir,
      status: { active_profile_id: profile, instance_nonce: instanceNonce },
      localConnection: { deviceId: localId },
    }) as DesktopStateSnapshot
    const key = radarStorageKey(alice, true, desktop("p1"))!
    expect(radarStorageKey(null, false, null)).toBeNull()
    expect(radarStorageKey(null, true, null)).toBeNull()
    expect(radarStorageKey(alice, true, desktop("p1", "restart"))).toBe(key)
    const otherKeys = [
      radarStorageKey(bob, true, desktop("p1")),
      radarStorageKey(alice, true, desktop("p2")),
      radarStorageKey(alice, true, desktop("p1", "first", "synthetic-test-B")),
      radarStorageKey(alice, true, desktop(null)),
      radarStorageKey(alice, true, desktop(null, "first", "synthetic-test-A", "p1")),
      radarStorageKey(alice, false, null),
      radarStorageKey(null, true, desktop("p1")),
    ]
    expect(otherKeys.every((other) => other !== key)).toBe(true)
    expect(radarStorageKey(alice, false, null)).not.toBe(radarStorageKey({ ...alice, serverUrl: "https://another.test" }, false, null))

    const storage = memoryStorage()
    const store = new RadarStore(key, () => storage)
    store.changePrefs((prefs) => ({ ...prefs, mode: "matrix", mini: true, watches: [{ key: basic.key, alias: "My label" }] }))
    for (const other of otherKeys) expect(new RadarStore(other, () => storage).getSnapshot().prefs.watches).toEqual([])
    const restored = new RadarStore(key, () => storage).getSnapshot()
    expect(restored.prefs).toMatchObject({ mode: "matrix", mini: true, watches: [{ key: basic.key, alias: "My label" }] })
    expect(restored.alerts).toEqual([])
    expect(storage.setItem.mock.lastCall?.[1]).not.toMatch(/Test conversation|Test machine|Member|alerts/)
  })

  it("ignores corrupt storage and keeps UI edits from rebuilding subscriptions or writing no-ops", () => {
    const storage = memoryStorage()
    storage.getItem.mockReturnValue("{")
    const store = new RadarStore("test", () => storage)
    expect(store.getSnapshot().prefs.mode).toBe("radar")
    store.changePrefs((prefs) => ({ ...prefs, watches: [{ key: basic.key }] }))
    const membership = store.getSnapshot().subscriptions
    store.update(basic.key, { alias: " work ", pinned: true, readAt: 120, forceUnread: true })
    store.changePrefs((prefs) => ({ ...prefs, mode: "list", mini: true, position: { x: 32, y: 12 } }))
    expect(store.getSnapshot().subscriptions).toBe(membership)
    expect(membership).toEqual([{ key: basic.key }])
    expect(store.getSnapshot().prefs.watches[0]?.alias).toBe("work")
    store.update(basic.key, { alias: " work " })
    expect(storage.setItem).toHaveBeenCalledTimes(3)
    store.update(basic.key, { alias: "" })
    expect(store.getSnapshot().prefs.watches[0]?.alias).toBeUndefined()
    store.changePrefs((prefs) => ({ ...prefs, watches: [] }))
    expect(store.getSnapshot().subscriptions).not.toBe(membership)
  })

  it("fails closed during a local-only Desktop disconnect and rehydrates the same machine on return", () => {
    const disconnected = { dataDir: "synthetic-local-instance", status: null, localConnection: null } as DesktopStateSnapshot
    const connected = (deviceId: string) => ({ ...disconnected, localConnection: { deviceId } }) as DesktopStateSnapshot
    const disk = memoryStorage()
    const initialKey = radarStorageKey(null, true, connected("machine-A"))
    const initial = new RadarStore(initialKey, () => disk)
    initial.changePrefs((prefs) => ({ ...prefs, mini: true, watches: [{ key: basic.key, alias: "Local machine A" }] }))

    const unknownKey = radarStorageKey(null, true, disconnected)
    expect(unknownKey).toBeNull()
    const unknown = new RadarStore(unknownKey, () => disk)
    unknown.changePrefs((prefs) => ({ ...prefs, mode: "board" }))
    expect(unknown.getSnapshot()).toMatchObject({ prefs: { watches: [], mini: false, mode: "radar" }, alerts: [] })
    expect(disk.setItem).toHaveBeenCalledTimes(1)
    expect(new RadarStore(radarStorageKey(null, true, connected("machine-B")), () => disk).getSnapshot().prefs.watches).toEqual([])
    const restored = new RadarStore(radarStorageKey(null, true, connected("machine-A")), () => disk)
    expect(restored.getSnapshot()).toMatchObject({ prefs: { mini: true, watches: [{ key: basic.key, alias: "Local machine A" }] }, alerts: [] })
  })

  it("marks through the native API in order, applies local read overrides and never announces an RPC echo", async () => {
    const { store, observe } = setup()
    const original = source("unread")
    observe([basic])
    expect(observe([original])).toHaveLength(1)
    const item = projectRadar([original], store.getSnapshot().prefs, {})[0]!
    const { actions, live, mark, push } = actionHarness(store, item, original)
    actions.mark(item, true)
    expect(store.getSnapshot().prefs.watches[0]).toMatchObject({ readAt: 100, forceUnread: false })
    expect(observe([original])).toEqual([])
    actions.mark(item, false)
    expect(store.getSnapshot().prefs.watches[0]).toMatchObject({ readAt: 100, forceUnread: true })
    expect(projectRadar([basic], store.getSnapshot().prefs, {})[0]?.status).toBe("unread")
    expect(observe([original])).toEqual([])
    await vi.waitFor(() => expect(mark.mock.calls).toEqual([[live.devices[0], basic.sessionId, false], [live.devices[0], basic.sessionId, true]]))
    expect(push).not.toHaveBeenCalled()
    expect(observe([source("unread", 110)])).toEqual([{ key: basic.key, status: "unread" }])
  })

  it("routes using the active source, refuses stale account items and missing placeholders, and allows placeholder unfollow", () => {
    const valid = source("offline", 100, "share:device", "root:会话?#")
    const { store } = setup([valid])
    const item = projectRadar([valid], store.getSnapshot().prefs, {})[0]!
    const { actions, live, push, mark, retire } = actionHarness(store, item, valid)
    actions.visit(item)
    expect(push).toHaveBeenCalledExactlyOnceWith("/sessions/share%3Adevice/root%3A%E4%BC%9A%E8%AF%9D%3F%23")
    expect(mark).not.toHaveBeenCalled()
    expect(radarVisitHref(source("idle", 1, ".."))).toBeUndefined()
    expect(radarVisitHref(source("idle", 1, "device", "a/b"))).toBeUndefined()
    expect(radarVisitHref(source("idle", 1, "device", "\ud800"))).toBeUndefined()

    live.sources.clear()
    actions.visit(item)
    expect(push).toHaveBeenCalledTimes(1)
    actions.follow(valid.deviceId, valid.sessionId)
    expect(store.getSnapshot().prefs.watches).toEqual([])
    actions.follow(valid.deviceId, valid.sessionId) // no accessible source to add
    expect(store.getSnapshot().prefs.watches).toEqual([])

    retire()
    actions.configure({ mini: true })
    actions.mark(item, false)
    actions.visit(item)
    expect(store.getSnapshot().prefs.mini).toBe(false)
    expect(push).toHaveBeenCalledTimes(1)
    expect(mark).not.toHaveBeenCalled()
  })

  it("drops queued native writes and refreshes when an account retires mid-call", async () => {
    const { store } = setup()
    const item = projectRadar([basic], store.getSnapshot().prefs, {})[0]!
    const { actions, mark, retire, live } = actionHarness(store, item, basic)
    let finish!: () => void
    mark.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    actions.mark(item, false)
    actions.mark(item, true)
    await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(1))
    retire()
    finish()
    await store.queueMark(item.key, () => undefined)
    expect(mark).toHaveBeenCalledTimes(1)
    expect(live.refresh).not.toHaveBeenCalled()
  })

  it("defers to native sidebar reads after syncing unread, but keeps rejected writes as a local override", async () => {
    const { store, observe } = setup()
    const item = projectRadar([basic], store.getSnapshot().prefs, {})[0]!
    const { actions, mark } = actionHarness(store, item, basic)
    observe([basic])
    actions.mark(item, false)
    expect(projectRadar([basic], store.getSnapshot().prefs, {})[0]?.unread).toBe(true)
    await store.queueMark(item.key, () => undefined)
    expect(store.getSnapshot().prefs.watches[0]?.forceUnread).toBeUndefined()
    expect(observe([source("unread")])).toEqual([]) // native echo of the local mark
    expect(projectRadar([basic], store.getSnapshot().prefs, {})[0]?.unread).toBe(false) // native read elsewhere

    mark.mockRejectedValueOnce(new Error("device rejected write"))
    actions.mark(item, false)
    await store.queueMark(item.key, () => undefined)
    expect(store.getSnapshot().prefs.watches[0]?.forceUnread).toBe(true)
    expect(projectRadar([basic], store.getSnapshot().prefs, {})[0]?.unread).toBe(true)
  })
})

type ActionContext = NonNullable<ReturnType<Parameters<typeof bindRadarActions>[1]>>

function actionHarness(store: RadarStore, item: ReturnType<typeof projectRadar>[number], value: Source) {
  const mark = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined)
  const push = vi.fn()
  const live: ActionContext = {
    store,
    generation: { markSessionRead: mark } as unknown as ActionContext["generation"],
    knownItems: new WeakSet([item]),
    sources: new Map([[value.key, value]]),
    devices: [{ id: value.deviceId, presence: "online" }] as ActionContext["devices"],
    refresh: vi.fn().mockResolvedValue(undefined),
  }
  let active: ActionContext | null = live
  return { actions: bindRadarActions(store, () => active, push), live, mark, push, retire: () => { active = null } }
}

describe("in-app radar reminders", () => {
  it("starts silently, ignores same-stage updates and older replays, and clears on data generation changes", () => {
    const { store, observe, storage } = setup()
    expect(observe([source("waiting")])).toEqual([])
    observe([source("running", 105)])
    expect(observe([source("waiting", 110)])).toEqual([{ key: basic.key, status: "waiting" }])
    store.dismiss(basic.key)
    expect(observe([source("running", 106)])).toEqual([])
    expect(observe([source("waiting", 112)])).toEqual([])
    expect(observe([source("error", 120)])).toEqual([{ key: basic.key, status: "error" }])
    expect(observe([], {}, null)).toEqual([])
    expect(observe([source("error", 125)], {}, {})).toEqual([])
    expect(storage.setItem).toHaveBeenCalledTimes(1)
  })

  it("does not consume a deferred result on Slots EOF; reconnected terminal evidence alerts once", () => {
    const { store, observe } = setup([basic], true)
    const result = source("idle", 100, "device", "session", true)
    expect(observe([result], { [basic.key]: team("running") })).toEqual([])
    expect(observe([result])).toEqual([])
    expect(observe([result], { [basic.key]: team("running") })).toEqual([])
    expect(observe([result], { [basic.key]: team("completed") })).toEqual([{ key: basic.key, status: "unread" }])
    store.dismiss(basic.key)
    expect(observe([result], { [basic.key]: team("completed") })).toEqual([])
  })

  it("requires settlement evidence from workers that join after the first deferred frame", () => {
    const { observe } = setup([basic], true)
    const result = source("idle", 100, "device", "session", true)
    const joining = { id: "late", name: "Second member", phase: "running" } as const
    observe([result], { [basic.key]: team("running") })
    observe([result], { [basic.key]: { known: true, members: [...team("running").members, joining] } })
    expect(observe([result], { [basic.key]: team("completed") })).toEqual([])
    expect(observe([result], { [basic.key]: { known: true, members: [{ ...joining, phase: "completed" }] } }))
      .toEqual([{ key: basic.key, status: "unread" }])
  })

  it("does not announce a consumed unread version after a same-version clear and replay", () => {
    const { store, observe } = setup()
    observe([source("idle", 90)])
    expect(observe([source("unread", 100)])).toHaveLength(1)
    store.dismiss(basic.key)
    expect(observe([source("idle", 100)])).toEqual([])
    expect(observe([source("unread", 100)])).toEqual([])
    observe([source("idle", 100)])
    expect(observe([source("unread", 101)])).toHaveLength(1)
  })

  it("alerts for a second native turn even when the unread bit never cleared", () => {
    const { store, observe } = setup()
    expect(observe([source("unread", 100)])).toEqual([])
    expect(observe([source("running", 110, "device", "session", true)])).toEqual([])
    expect(observe([source("unread", 120)])).toEqual([{ key: basic.key, status: "unread" }])
    store.dismiss(basic.key)
    expect(observe([source("unread", 125)])).toEqual([])
  })

  it("keeps the last unread silent across same-version team activity and a swarm toggle", () => {
    const { store, observe } = setup([basic], true)
    const result = source("unread")
    observe([result])
    observe([result], { [basic.key]: team("running") })
    expect(observe([result], { [basic.key]: team("completed") })).toEqual([])
    expect(observe([result], { [basic.key]: team("running") })).toEqual([])
    store.changePrefs((prefs) => ({ ...prefs, swarm: false }))
    expect(observe([result])).toEqual([])
  })

  it("prioritizes waiting/error then newest result and limits to 4 globally and 2 per device", () => {
    const frames = [
      source("waiting", 101, "a", "1"), source("waiting", 102, "a", "2"), source("waiting", 103, "a", "3"),
      source("error", 104, "b", "1"), source("unread", 105, "b", "2"), source("unread", 106, "c", "1"),
    ]
    const { store, observe } = setup(frames)
    observe(frames.map((row) => ({ ...row, status: "idle", updated: 100, unread: false })))
    const alerts = observe(frames)
    expect(alerts.map(({ key }) => key)).toEqual([frames[3]!.key, frames[2]!.key, frames[1]!.key, frames[5]!.key])
    store.dismiss(frames[3]!.key)
    expect(observe(frames).map(({ key }) => key)).toEqual([frames[2]!.key, frames[1]!.key, frames[5]!.key])
  })
})
