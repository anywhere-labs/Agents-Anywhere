import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { AapClientError, type SlotSummary, type SlotsWatchEvent } from "@/lib/aap/web-client"
import { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { createSessionMergeState, type SessionMergeState } from "@/lib/mesh/session-merge"
import type { DesktopStateSnapshot } from "@/lib/platform/desktop"
import { radarSlotTargets, radarSources, useRadarFeed } from "@/lib/radar/feed"
import { radarKey } from "@/lib/radar/model"
import { getRadarSlotPool, MAX_RADAR_SLOT_STREAMS, RADAR_EMPTY_SUMMARY_GRACE_MS, RADAR_FIRST_SNAPSHOT_MS, RADAR_OPEN_RETRY_COOLDOWN_MS, RadarSlotPool, type SlotClient, type SlotTarget } from "@/lib/radar/slots"
import { observeRadarSummaryStream, radarLocalSummaryScope, WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"

const early = "2026-01-01T00:00:00.000Z"
const late = "2026-01-01T00:00:01.000Z"

function device(id: string, patch: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id, name: "Fixture Device", platform: "windows", connector_version: "test", mode_hint: "normal",
    presence: "online", created_at: early, last_seen_at: early, ...patch,
  }
}

function session(deviceId: string, id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    device_id: deviceId, id, agent: "fixture", title: "Fixture Session", cwd: "C:\\work\\fixture",
    state: "idle", unread: false, pinned: false, updated_at: early, ...patch,
  }
}

function target(deviceId = "a", sessionId = "s1"): SlotTarget {
  return { key: radarKey(deviceId, sessionId), device: device(deviceId), sessionId }
}

function slot(id: string, patch: Partial<SlotSummary> = {}): SlotSummary {
  return { id, title: "Fixture Member", kind: "timeline", role: "subagent", status: "running", updated_at: early, ...patch }
}

function fakeStreams() {
  const calls: {
    device: SlotTarget["device"]
    sessionId: string
    kinds: string[]
    signal: AbortSignal
    push: (event: SlotsWatchEvent) => void
    close: () => void
  }[] = []
  const client: SlotClient = {
    watchSessionSlots(device, sessionId, kinds, signal) {
      const queued: SlotsWatchEvent[] = []
      let wake: (() => void) | undefined
      let ended = false
      const close = () => { ended = true; wake?.() }
      calls.push({ device, sessionId, kinds, signal, push(event) { queued.push(event); wake?.() }, close })
      return (async function* () {
        signal.addEventListener("abort", close, { once: true })
        try {
          while (!ended && !signal.aborted) {
            const event = queued.shift()
            if (event) yield event
            else await new Promise<void>((resolve) => { wake = resolve })
          }
        } finally {
          signal.removeEventListener("abort", close)
        }
      })()
    },
  }
  return { client, calls }
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

afterEach(() => vi.useRealTimers())

describe("Radar native summaries", () => {
  it("reacts to actual stream EOF or rejection, waits for a new snapshot, and never modifies native state", async () => {
    const devices = [device("a")]
    const native = createSessionMergeState({ a: { projects: [], sessions: [session("a", "s1", { state: "running" })] } })
    native.byDevice.a = { ...native.byDevice.a, status: "ok", stale: false }
    const disconnected = new Set<string>()
    const input = { devices, meshConnected: true, deviceTrusts: {}, encryptedMeshStates: {}, isLocalDevice: () => false, radarSummaryDisconnected: disconnected }
    const watches = [{ key: radarKey("a", "s1") }]
    const freshness = vi.fn((fresh: boolean) => { if (fresh) disconnected.delete("a"); else disconnected.add("a") })
    const closed = observeRadarSummaryStream((async function* () { yield { type: "sessions_snapshot" } })(), () => true, freshness)
    expect(await closed.next()).toMatchObject({ done: false, value: { type: "sessions_snapshot" } })
    expect(radarSources(input, native)[0].status).toBe("running")
    expect((await closed.next()).done).toBe(true)
    expect(freshness.mock.calls).toEqual([[true], [false]])
    expect(radarSources(input, native)[0].status).toBe("offline")
    expect(radarSlotTargets(radarSources(input, native), devices, watches)).toEqual([])

    const recovered = observeRadarSummaryStream((async function* () {
      yield { type: "session_upsert" }
      yield { type: "sessions_snapshot" }
      yield { type: "session_deleted" }
      throw new Error("denied")
    })(), () => true, freshness)
    await recovered.next()
    await recovered.next()
    expect(radarSources(input, native)[0].status).toBe("offline")
    await recovered.next()
    expect(radarSources(input, native)[0].status).toBe("running")
    await expect(recovered.next()).rejects.toThrow("denied")
    expect(radarSources(input, native)[0].status).toBe("offline")
    expect(native.byDevice.a).toMatchObject({ status: "ok", stale: false, sessions: [{ state: "running" }] })
  })

  it("does not mark an intentionally aborted account or route as disconnected", async () => {
    let active = true
    const freshness = vi.fn()
    const stream = observeRadarSummaryStream((async function* () { yield { type: "sessions_snapshot" } })(), () => active, freshness)
    await stream.next()
    active = false
    await stream.return(undefined)
    expect(freshness).not.toHaveBeenCalled()
  })

  it("hides prior Desktop sources and waits for a snapshot under a matching local identity", () => {
    function desktop(profile: string | null, binding: string | null, connection: string, dir = "fixture") {
      const state: Pick<DesktopStateSnapshot, "dataDir" | "status" | "localConnection"> = {
        dataDir: dir,
        status: { active_profile_id: profile, device_id: binding } as NonNullable<DesktopStateSnapshot["status"]>,
        localConnection: { deviceId: connection } as NonNullable<DesktopStateSnapshot["localConnection"]>,
      }
      return state as DesktopStateSnapshot
    }
    const priorScope = radarLocalSummaryScope(desktop("old", "a", "a"))
    expect(priorScope).not.toBe(radarLocalSummaryScope(desktop("new", "a", "a")))
    expect(priorScope).not.toBe(radarLocalSummaryScope(desktop("old", "a", "a", "other directory")))
    expect(radarLocalSummaryScope(desktop("new", "b", "a"))).toBe(null)
    expect(radarLocalSummaryScope(desktop(null, null, "a"), new Set(["a"]))).toBe(null)

    const native = createSessionMergeState({
      a: { projects: [], sessions: [session("a", "old")] },
      b: { projects: [], sessions: [session("b", "current")] },
      c: { projects: [], sessions: [session("c", "remote")] },
    })
    const input = { devices: [device("a"), device("b", { is_local: true }), device("c")], meshConnected: true, deviceTrusts: {}, encryptedMeshStates: {},
      isLocalDevice: (id: string) => id === "b", radarLocalDeviceIds: new Set(["a", "b"]) }
    expect(radarSources({ ...input, radarLocalSummariesReady: false }, native).map((source) => source.deviceId)).toEqual(["c"])
    expect(radarSources({ ...input, radarLocalSummariesReady: true }, native).map((source) => source.deviceId)).toEqual(["b", "c"])
  })

  it("fails closed if the provider still holds another account's summaries", () => {
    const renderFeed = (sessionSummariesReady: boolean) => {
      const state: Pick<WorkbenchContextValue, "sessionSummariesReady" | "devices" | "meshConnected" | "deviceTrusts" | "encryptedMeshStates" | "isLocalDevice" | "mergeState" | "tunnelManager"> = {
        sessionSummariesReady,
        devices: [device("a")], meshConnected: true, deviceTrusts: {}, encryptedMeshStates: {}, isLocalDevice: () => false,
        mergeState: createSessionMergeState({ a: { projects: [], sessions: [session("a", "s1")] } }),
        tunnelManager: new DeviceTunnelManager("synthetic-account", null),
      }
      function Probe() {
        const { sources } = useRadarFeed([{ key: radarKey("a", "s1") }], true)
        return createElement("p", null, sources[0]?.title || "empty")
      }
      return renderToStaticMarkup(createElement(WorkbenchContext, { value: state as WorkbenchContextValue }, createElement(Probe)))
    }
    expect(renderFeed(false)).toBe("<p>empty</p>")
    expect(renderFeed(true)).toBe("<p>Fixture Session</p>")
  })

  it("projects only visible device/session summaries, never local first-message title previews or raw id fallbacks", () => {
    const native = createSessionMergeState({
      a: { projects: [], sessions: [session("a", "s1", { state: "waiting", unread: true }), session("a", "s2", { archived: true }), session("a", "s3", { hidden: true }), session("b", "s4")] },
      removed: { projects: [], sessions: [session("removed", "s1")] },
    })
    native.byDevice.a = { ...native.byDevice.a, status: "ok", stale: false, titlePreviews: new Map([["s1", { placeholder: "Fixture Session", preview: "Private test preview" }]]) }
    const input = { devices: [device("a", { name: "a" })], meshConnected: true, deviceTrusts: {}, encryptedMeshStates: {}, isLocalDevice: () => false }
    expect(radarSources(input, native)).toEqual([{
      deviceId: "a", sessionId: "s1", key: radarKey("a", "s1"), device: "", title: "Fixture Session",
      project: "fixture", unread: true, status: "waiting", updated: Date.parse(early),
    }])
    expect(radarSources({ ...input, meshConnected: false }, native)[0].status).toBe("offline")
    native.byDevice.a.stale = true
    expect(radarSources(input, native)[0].status).toBe("offline")
  })

  it("keeps a live LAN peer reachable without cloud Mesh, but not a cloud relay", () => {
    const devices = [
      device("lan", { mode_hint: "encrypted", is_lan: true }),
      device("relay", { mode_hint: "encrypted", is_lan: true, lan_via_cloud: true }),
      device("offline-lan", { mode_hint: "encrypted", is_lan: true, presence: "offline" }),
    ]
    const byDevice: SessionMergeState["byDevice"] = Object.fromEntries(devices.map(({ id }) => [id, {
      projects: [], sessions: [session(id, "s1", { state: "running" })], status: "ok", stale: false,
    }]))
    const input = { devices, meshConnected: false, deviceTrusts: {}, encryptedMeshStates: {}, isLocalDevice: () => false }
    const watches = devices.map(({ id }) => ({ key: radarKey(id, "s1") }))
    const sources = radarSources(input, { byDevice })
    expect(sources.map((source) => source.status)).toEqual(["running", "offline", "offline"])
    expect(radarSlotTargets(sources, devices, watches).map((target) => target.key)).toEqual([radarKey("lan", "s1")])
    expect(radarSources({ ...input, meshConnected: true }, { byDevice }).map((source) => source.status))
      .toEqual(["running", "running", "offline"])

    const reconnecting = radarSources({ ...input, radarSummaryDisconnected: new Set(["lan"]) }, { byDevice })
    expect(reconnecting[0].status).toBe("offline")
    expect(radarSlotTargets(reconnecting, devices, watches)).toEqual([])
    expect(radarSources(input, { byDevice: { ...byDevice, lan: { ...byDevice.lan, stale: true } } })[0].status).toBe("offline")
  })

  it("derives slot demand only for followed reachable sessions", () => {
    const devices = [device("a"), device("b", { presence: "offline" }), device("c", { mode_hint: "encrypted" })]
    const byDevice: SessionMergeState["byDevice"] = Object.fromEntries(devices.map(({ id }) => [id, {
      projects: [], sessions: [session(id, "followed"), session(id, "not-followed")], status: "ok", stale: false,
    }]))
    const sources = radarSources({ devices, meshConnected: true, deviceTrusts: {}, encryptedMeshStates: {}, isLocalDevice: () => false }, { byDevice })
    const watches = ["a", "b", "c", "missing", "a"].map((id) => ({ key: radarKey(id, "followed") }))
    expect(radarSlotTargets(sources, devices, watches).map((t) => t.key)).toEqual([radarKey("a", "followed")])
  })
})

describe("Radar slot summary streams", () => {
  it("filters only subagent timelines, stores no extra payload, and never guesses a terminal phase", async () => {
    const { client, calls } = fakeStreams()
    const pool = new RadarSlotPool(client)
    const owner = Symbol()
    const t = target()
    const notify = vi.fn()
    const unsubscribe = pool.subscribe(notify)
    pool.setTargets(owner, [t])
    expect(calls[0].kinds).toEqual(["timeline"])
    calls[0].push({ type: "slot_summary_upsert", slot: slot("member", { status: "completed" }) })
    await flush()
    expect(pool.getSnapshot().size).toBe(0)
    calls[0].push({ type: "slots_snapshot", slots: [slot("main", { role: "main" }), slot("log", { kind: "log" })] })
    await flush()
    expect(pool.getSnapshot().size).toBe(0)
    calls[0].push({ type: "slot_summary_upsert", slot: slot("member", {
      title: "member", summary: "not retained", status: "waiting_interaction", updated_at: late,
    }) })
    await flush()
    expect(pool.getSnapshot().get(t.key)?.team).toEqual({ known: true, members: [{ id: "member", name: "", phase: "waiting" }] })
    calls[0].push({ type: "slot_summary_upsert", slot: slot("member", { status: "completed" }) })
    await flush()
    expect(pool.getSnapshot().get(t.key)?.team.members[0].phase).toBe("waiting")
    expect(notify).toHaveBeenCalledTimes(1)
    calls[0].push({ type: "slot_deleted", slot_id: "member" })
    await flush()
    expect(pool.getSnapshot().has(t.key)).toBe(false)
    unsubscribe()
    pool.setTargets(owner, [])
    expect(calls[0].signal.aborted).toBe(true)
  })

  it("shares per client, caps globally and per device, and does not churn retained streams", async () => {
    const { client, calls } = fakeStreams()
    const pool = getRadarSlotPool(client)
    expect(getRadarSlotPool(client)).toBe(pool)
    expect(getRadarSlotPool(fakeStreams().client)).not.toBe(pool)
    const a = Symbol()
    const b = Symbol()
    const same = target("a", "2")
    pool.setTargets(a, [target("a", "1"), same, target("a", "3"), target("b", "1"), target("c", "1"), target("d", "1")])
    expect(calls).toHaveLength(MAX_RADAR_SLOT_STREAMS)
    expect(calls.map((s) => `${s.device.id}/${s.sessionId}`)).toEqual(["a/1", "a/2", "b/1", "c/1"])
    pool.setTargets(b, [same])
    expect(calls).toHaveLength(MAX_RADAR_SLOT_STREAMS)
    pool.setTargets(a, [])
    expect(calls.map((s) => s.signal.aborted)).toEqual([true, false, true, true])
    pool.setTargets(b, [])
    expect(calls.every((s) => s.signal.aborted)).toBe(true)
    await flush()
  })

  it("clears state on unexpected EOF and waits for a new snapshot on reconnect", async () => {
    vi.useFakeTimers()
    const { client, calls } = fakeStreams()
    const owner = Symbol()
    const t = target()
    const pool = new RadarSlotPool(client)
    pool.setTargets(owner, [t])
    calls[0].push({ type: "slots_snapshot", slots: [slot("member")] })
    await flush()
    expect(pool.getSnapshot().has(t.key)).toBe(true)
    calls[0].close()
    await flush()
    expect(pool.getSnapshot().has(t.key)).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(2)
    calls[1].push({ type: "slot_summary_upsert", slot: slot("member", { status: "completed", updated_at: late }) })
    await flush()
    expect(pool.getSnapshot().has(t.key)).toBe(false)
    calls[1].push({ type: "slots_snapshot", slots: [slot("member", { status: "completed", updated_at: late })] })
    await flush()
    expect(pool.getSnapshot().get(t.key)?.team.members[0].phase).toBe("completed")
    calls[1].close()
    await flush()
    pool.setTargets(owner, [])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(calls).toHaveLength(2)
  })

  it("rejects stale member phases replayed on the same connection target", async () => {
    vi.useFakeTimers()
    const { client, calls } = fakeStreams()
    const owner = Symbol()
    const t = target()
    const pool = new RadarSlotPool(client)
    pool.setTargets(owner, [t])
    calls[0].push({ type: "slots_snapshot", slots: [slot("member")] })
    calls[0].push({ type: "slot_summary_upsert", slot: slot("member", { status: "waiting_interaction", updated_at: late }) })
    await flush()
    calls[0].close()
    await flush()
    expect(pool.getSnapshot().size).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    calls[1].push({ type: "slots_snapshot", slots: [slot("member")] })
    await flush()
    expect(pool.getSnapshot().get(t.key)?.team.members[0].phase).toBe("waiting")
    calls[1].push({ type: "slots_snapshot", slots: [] })
    calls[1].push({ type: "slot_summary_upsert", slot: slot("member") })
    await flush()
    expect(pool.getSnapshot().size).toBe(0)
    pool.setTargets(owner, [])
  })

  it("does not carry a member's phases into a different manager or after all consumers leave", async () => {
    const first = fakeStreams()
    const second = fakeStreams()
    const owner = Symbol()
    const t = target()
    const before = getRadarSlotPool(first.client)
    before.setTargets(owner, [t])
    first.calls[0].push({ type: "slots_snapshot", slots: [slot("same", { status: "completed", updated_at: late })] })
    await flush()
    expect(before.getSnapshot().get(t.key)?.team.members[0].phase).toBe("completed")
    before.setTargets(owner, [])
    expect(first.calls[0].signal.aborted).toBe(true)
    expect(before.getSnapshot().size).toBe(0)
    for (const [pool, calls] of [[getRadarSlotPool(second.client), second.calls], [before, first.calls]] as const) {
      pool.setTargets(owner, [t])
      calls.at(-1)?.push({ type: "slots_snapshot", slots: [slot("same", { status: "running" })] })
      await flush()
      expect(pool.getSnapshot().get(t.key)?.team.members[0].phase).toBe("running")
      pool.setTargets(owner, [])
    }
  })

  it("does not retry unsupported streams or fabricate members", async () => {
    vi.useFakeTimers()
    const { client, calls } = fakeStreams()
    const watchSessionSlots = vi.fn<SlotClient["watchSessionSlots"]>((...args) => {
      if (args[1] !== "unsupported") return client.watchSessionSlots(...args)
      return (async function* () { throw new AapClientError("unsupported_capability", "fixture") })()
    })
    const owner = Symbol()
    const pool = new RadarSlotPool({ watchSessionSlots })
    const wanted = [target("a", "unsupported"), target("a", "s2"), target("a", "s3")]
    pool.setTargets(owner, wanted)
    await flush()
    expect(calls.map((s) => s.sessionId)).toEqual(["s2", "s3"])
    pool.setTargets(owner, wanted)
    expect(watchSessionSlots.mock.calls.filter((args) => args[1] === "unsupported")).toHaveLength(1)
    expect(pool.getSnapshot().size).toBe(0)
    pool.setTargets(owner, [])
  })

  it("moves past silent streams and prioritizes actively running or waiting follows", async () => {
    vi.useFakeTimers()
    const { client, calls } = fakeStreams()
    const owner = Symbol()
    const pool = new RadarSlotPool(client)
    pool.setTargets(owner, [target("a", "older"), target("a", "later"), { ...target("a", "active"), active: true }])
    expect(calls.map((s) => s.sessionId)).toEqual(["active", "older"])
    calls[0].push({ type: "slots_snapshot", slots: [] })
    await flush()
    await vi.advanceTimersByTimeAsync(RADAR_FIRST_SNAPSHOT_MS)
    expect(calls[0].signal.aborted).toBe(false)
    expect(calls[1].signal.aborted).toBe(true)
    expect(calls.map((s) => s.sessionId)).toEqual(["active", "older", "later"])
    pool.setTargets(owner, [])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("retries consecutive premature EOFs only after cooling down without giving up on transient transport", async () => {
    vi.useFakeTimers()
    const { client, calls } = fakeStreams()
    const owner = Symbol()
    const a = target()
    const pool = new RadarSlotPool(client)
    pool.setTargets(owner, [a])
    for (let i = 0; i < 3; i++) {
      calls[i].close()
      await flush()
      if (i < 2) await vi.advanceTimersByTimeAsync(1_000 * (2 ** i))
    }
    await vi.advanceTimersByTimeAsync(RADAR_OPEN_RETRY_COOLDOWN_MS - 1)
    expect(calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(4)
    calls[3].push({ type: "slots_snapshot", slots: [slot("recovered")] })
    await flush()
    expect(pool.getSnapshot().get(a.key)?.team.members[0].id).toBe("recovered")
    pool.setTargets(owner, [])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("releases a quiet empty compatibility snapshot and retries when an idle follow becomes active", async () => {
    vi.useFakeTimers()
    const { client, calls } = fakeStreams()
    const owner = Symbol()
    const pool = new RadarSlotPool(client)
    const empty = target("a", "empty")
    const regular = target("a", "regular")
    const later = target("a", "later")
    pool.setTargets(owner, [empty, regular, later])
    calls[0].push({ type: "slots_snapshot", slots: [] })
    calls[1].push({ type: "slots_snapshot", slots: [slot("worker")] })
    await flush()
    await vi.advanceTimersByTimeAsync(RADAR_EMPTY_SUMMARY_GRACE_MS)
    expect(calls.map((s) => s.sessionId)).toEqual(["empty", "regular", "later"])
    expect(pool.getSnapshot().has(empty.key)).toBe(false)
    pool.setTargets(owner, [empty, regular, later])
    expect(calls).toHaveLength(3)
    pool.setTargets(owner, [{ ...empty, active: true }, regular, later])
    expect(calls.map((s) => s.sessionId)).toEqual(["empty", "regular", "later", "empty"])
    pool.setTargets(owner, [])
  })

  it("keeps an active empty snapshot subscribed for a delayed member", async () => {
    vi.useFakeTimers()
    const { client, calls } = fakeStreams()
    const owner = Symbol()
    const pool = new RadarSlotPool(client)
    const active = { ...target("a", "active"), active: true }
    pool.setTargets(owner, [active])
    calls[0].push({ type: "slots_snapshot", slots: [] })
    await flush()
    await vi.advanceTimersByTimeAsync(RADAR_EMPTY_SUMMARY_GRACE_MS + 1_000)
    expect(calls[0].signal.aborted).toBe(false)
    expect(pool.getSnapshot().size).toBe(0)
    calls[0].push({ type: "slot_summary_upsert", slot: slot("delayed") })
    await flush()
    expect(pool.getSnapshot().get(active.key)?.team.members[0].id).toBe("delayed")
    pool.setTargets(owner, [])
  })

  it("raw tunnel opts into throwing legacy method errors instead of waiting for abort", async () => {
    const seen: { method: string; args: unknown }[] = []
    const manager = new DeviceTunnelManager("synthetic-account", null)
    const mesh = {
      serverStream: (_service: string, method: string, args: unknown) => {
        seen.push({ method, args })
        return {
          async *[Symbol.asyncIterator]() { throw new Error("Unknown stream method aap.v1.Sessions.watch_slots") },
          cancel: async () => undefined,
        }
      },
    }
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set("a", {
      deviceId: "a", mode: "normal", tunnelId: "synthetic", expiresAtMs: Date.now() + 60_000, mesh,
    })
    const ac = new AbortController()
    try {
      await expect(manager.watchSessionSlots(device("a"), "s1", ["timeline"], ac.signal, { unsupported: "throw" }).next())
        .rejects.toThrow("Unknown stream method")
      expect(seen).toEqual([{ method: "watch_slots", args: { session_id: "s1", kinds: ["timeline"] } }])
    } finally {
      ac.abort()
    }
  })
})
