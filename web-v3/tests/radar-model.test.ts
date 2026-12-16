import { describe, expect, it } from "vitest"
import { parsePrefs, projectRadar, radarKey, transitions, type Member, type Source, type Team, type Watch } from "../lib/radar/model"

const deviceId = "test-device"
const sessionId = "test-session"
const key = radarKey(deviceId, sessionId)

function source(patch: Partial<Source> = {}): Source {
  return {
    key, deviceId, sessionId, device: "Laptop", title: "Research", project: "Workspace",
    status: "idle", unread: false, updated: 100, ...patch,
  }
}

function member(phase: Member["phase"], id = "test-member"): Member {
  return { id, name: "Researcher", phase }
}

function known(...members: Member[]): Team {
  return { members, known: true }
}

function project(patch: Partial<Source> = {}, team?: Team, watch: Partial<Watch> = {}) {
  return projectRadar([source(patch)], parsePrefs({ watches: [{ key, ...watch }], swarm: true }), team ? { [key]: team } : {})
}

describe("radar preferences", () => {
  it("keeps identical session IDs on different devices separate and does not collide on separators", () => {
    expect(radarKey("device-a", sessionId)).not.toBe(radarKey("device-b", sessionId))
    expect(radarKey("device:a", "session")).not.toBe(radarKey("device", "a:session"))
    const unusual = radarKey('device"/ #', "会话\\\n:1")
    expect(parsePrefs({ watches: [{ key: unusual }] }).watches).toEqual([{ key: unusual }])
  })

  it("defaults corrupt preferences to a safe view with both opt-ins off", () => {
    const defaults = { watches: [], mode: "radar", mini: false, swarm: false }
    for (const bad of [undefined, null, "{broken", [], { mode: "x", mini: 1, swarm: "true", position: { x: 1, y: Infinity }, watches: {} }]) {
      expect(parsePrefs(bad)).toEqual(defaults)
    }
  })

  it("keeps valid settings, canonicalizes duplicate keys and discards invalid watch fields", () => {
    const anotherKey = radarKey(deviceId, "another-session")
    const prefs = parsePrefs({
      mode: "matrix", mini: true, position: { x: -5, y: 16, z: 7 }, swarm: true,
      watches: [
        null, { key: "__proto__" }, { key: '["", "s"]' }, { key: '["d", 1]' },
        { key: ` ${key}`, alias: "  Scratchpad ", pinned: true, readAt: 100, forceUnread: false, unread: true },
        { key, alias: "Duplicate" },
        { key: anotherKey, alias: " ", readAt: -1, pinned: "false", forceUnread: 1 },
      ],
      body: "ignored",
    })
    expect(prefs).toEqual({
      mode: "matrix", mini: true, position: { x: -5, y: 16 }, swarm: true,
      watches: [{ key, alias: "Scratchpad", readAt: 100, pinned: true, forceUnread: false }, { key: anotherKey }],
    })
    expect(parsePrefs(JSON.parse(JSON.stringify(prefs)))).toEqual(prefs)
    expect(parsePrefs({ watches: [{ key, alias: "a".repeat(121), readAt: NaN }] }).watches).toEqual([{ key, alias: "a".repeat(120) }])
    for (const mode of ["radar", "board", "list"]) expect(parsePrefs({ mode }).mode).toBe(mode)
  })
})

describe("radar projection", () => {
  it("includes watched sessions only, keeps aliases separate, and sorts pinned then recent", () => {
    const other = source({ deviceId: "desk", key: radarKey("desk", sessionId), updated: 200 })
    const pinned = source({ sessionId: "older", key: radarKey(deviceId, "older"), updated: 80 })
    const unwatched = source({ sessionId: "unwatched", key: radarKey(deviceId, "unwatched"), updated: 300 })
    const prefs = parsePrefs({ watches: [{ key, alias: "Local" }, { key: other.key }, { key: pinned.key, pinned: true }] })
    const items = projectRadar([other, pinned, unwatched, source(), source({ updated: 60, title: "Stale" })], prefs, {})
    expect(items.map((item) => item.key)).toEqual([pinned.key, other.key, key])
    expect(items[2]).toMatchObject({ alias: "Local", title: "Research", device: "Laptop", project: "Workspace", updated: 100 })
  })

  it("retains missing watches as offline without falling back to internal identifiers", () => {
    const prefs = parsePrefs({ watches: [{ key, alias: "Local" }], swarm: true })
    const [item] = projectRadar([], prefs, { [key]: known(member("running")) })
    expect(item).toMatchObject({
      key, sessionId, deviceId, alias: "Local", title: "", device: "", project: "", status: "offline",
      unread: false, updated: 0, members: [], known: false, active: 0,
    })
    expect(project({ status: "offline", unread: true }, known(member("waiting")))[0]).toMatchObject({ status: "offline", active: 0, unread: false })
    expect(project({ title: sessionId, device: deviceId }, known({ ...member("running"), name: "test-member" }))[0]).toMatchObject({
      title: "", device: "", members: [{ id: "test-member", name: "", phase: "running" }],
    })
  })

  it("counts only confirmed running members, promotes waiting, and preserves parent error", () => {
    const team = known(member("running", "r"), member("waiting", "w"), member("completed", "c"), member("failed", "f"), member("cancelled", "x"), member("unknown", "u"))
    const [waiting] = project({ unread: true }, team)
    expect(waiting).toMatchObject({ status: "waiting", active: 1, unread: true, known: true })
    expect(waiting.members).toHaveLength(6)
    expect(project({ status: "running" }, known(member("waiting")))[0]).toMatchObject({ status: "waiting", active: 0 })
    expect(project({ status: "error" }, team)[0]).toMatchObject({ status: "error", active: 1 })
    expect(project({ status: "waiting" }, known(member("running")))[0]).toMatchObject({ status: "waiting", active: 1 })
    expect(project({}, known(...team.members.slice(2)))[0]).toMatchObject({ status: "idle", active: 0 })
  })

  it("ignores disabled, incomplete and contradictory team evidence without mutating it", () => {
    const running = member("running")
    const ambiguous = known(running, { ...running, phase: "completed" }, member("running", "other"), member("running", "other"))
    expect(project({}, ambiguous)[0]).toMatchObject({ status: "running", active: 1, members: [{ phase: "unknown" }, { phase: "running" }] })
    expect(ambiguous.members).toHaveLength(4)
    expect(running.phase).toBe("running")
    expect(project({}, { ...ambiguous, known: false })[0]).toMatchObject({ status: "idle", active: 0, known: false, members: [] })
    expect(projectRadar([source()], parsePrefs({ watches: [{ key }] }), { [key]: known(running) })[0]).toMatchObject({
      status: "idle", known: false, active: 0, members: [],
    })
  })

  it("applies the bookmarked local read state only to the observed source version", () => {
    expect(project({ status: "unread" }, undefined, { readAt: 100 })[0]).toMatchObject({ status: "idle", unread: false })
    expect(project({ unread: true, updated: 101 }, undefined, { readAt: 100 })[0]).toMatchObject({ status: "unread", unread: true })
    expect(project({}, undefined, { readAt: 100, forceUnread: true })[0]).toMatchObject({ status: "unread", unread: true })
    expect(project({ updated: 101 }, undefined, { readAt: 100, forceUnread: true })[0]).toMatchObject({ status: "idle", unread: false })
  })
})

describe("radar alerts", () => {
  it("is silent for initial data, newly followed keys, disconnects and the first reconnect snapshot", () => {
    const waiting = project({ status: "waiting" })
    expect(transitions([], waiting)).toEqual([])
    const other = source({ key: radarKey("desk", sessionId), deviceId: "desk", status: "error" })
    const withAnother = projectRadar([source({ status: "waiting" }), other], parsePrefs({ watches: [{ key }, { key: other.key }] }), {})
    expect(transitions(waiting, withAnother)).toEqual([])
    const offline = projectRadar([], parsePrefs({ watches: [{ key }] }), {})
    expect(transitions(waiting, offline)).toEqual([])
    for (const status of ["waiting", "error", "unread"] as const) {
      expect(transitions(offline, project({ status, updated: 110 }))).toEqual([])
    }
  })

  it("alerts for parent waiting and error edges, not duplicate statuses or regressed timestamps", () => {
    const idle = project()
    const waiting = project({ status: "waiting", updated: 110 })
    const error = project({ status: "error", updated: 120 })
    expect(transitions(idle, waiting)).toEqual(waiting)
    expect(transitions(waiting, error)).toEqual(error)
    expect(transitions(waiting, project({ status: "waiting", updated: 130 }))).toEqual([])
    expect(transitions(error, waiting)).toEqual([])
    expect(transitions(error, project({ status: "idle", unread: true, updated: 110 }))).toEqual([])
  })

  it("suppresses an initial team wait, without suppressing a genuine parent wait on that same frame", () => {
    const idle = project()
    const waiting = project({}, known(member("waiting")))
    const parentWaiting = project({ status: "waiting" }, known(member("waiting")))
    expect(transitions(idle, waiting)).toEqual([])
    expect(transitions(idle, parentWaiting)).toEqual(parentWaiting)
    expect(transitions(project({}, known(member("running"))), waiting)).toEqual(waiting)
    expect(transitions(waiting, waiting)).toEqual([])
  })

  it("alerts when the parent starts waiting while a member is already waiting", () => {
    const team = known(member("waiting"))
    const running = project({ status: "running", updated: 100 })
    const memberWaiting = project({ status: "running", updated: 100 }, team)
    const parentWaiting = project({ status: "waiting", updated: 101 }, team)

    expect(memberWaiting[0].status).toBe("waiting")
    expect(parentWaiting[0].status).toBe("waiting")
    expect(transitions(running, memberWaiting)).toEqual([])
    expect(transitions(memberWaiting, parentWaiting)).toEqual(parentWaiting)
    expect(transitions(parentWaiting, project({ status: "waiting", updated: 102 }, team))).toEqual([])
    expect(transitions(memberWaiting, project({ status: "waiting", updated: 99 }, team))).toEqual([])
  })

  it("waits for real native unread, whether it arrives ahead of or after parent settlement", () => {
    const running = project({ status: "running" })
    const early = project({ status: "running", unread: true })
    const idle = project({ status: "idle" })
    const unread = project({ status: "idle", unread: true })
    expect(transitions(running, early)).toEqual([])
    expect(transitions(running, idle)).toEqual([])
    expect(transitions(early, unread)).toEqual(unread)
    expect(transitions(idle, unread)).toEqual(unread)
    expect(transitions(unread, project({ unread: true, updated: 101 }))).toEqual([])
    expect(transitions(idle, project({}, undefined, { readAt: 100, forceUnread: true }))).toEqual([])
  })

  it("releases a deferred parent result once the known running and waiting members settle", () => {
    const early = project({ unread: true }, known(member("running", "r"), member("waiting", "w")))
    const someDone = project({ unread: true }, known(member("completed", "r"), member("running", "w")))
    const done = project({ unread: true }, known(member("completed", "r"), member("cancelled", "w")))
    expect(transitions(early, someDone)).toEqual([])
    expect(transitions(someDone, done)).toEqual(done)
    expect(transitions(early, done)).toEqual(done)
    expect(transitions(done, done)).toEqual([])
    expect(transitions(early, project({}, known(member("failed", "r"), member("cancelled", "w"))))).toEqual([])
  })

  it("never treats a lost, deleted or unclear active member as a completed one", () => {
    const busy = project({ unread: true }, known(member("running")))
    for (const team of [undefined, known(), known(member("unknown")), { known: false, members: [member("completed")] }]) {
      const state = project({ unread: true }, team)
      expect(state[0]).toMatchObject({ status: "unread", unread: true, active: 0 })
      expect(transitions(busy, state)).toEqual([])
    }
    const fresh = project({ unread: true, updated: 101 })
    expect(transitions(project({}, known(member("running"))), fresh)).toEqual(fresh)
  })
})
