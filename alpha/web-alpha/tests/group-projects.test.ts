import { describe, expect, it } from "vitest"
import type { JoinChoice, Member } from "@/lib/groups/model"
import { commonGroupDevice, groupProjectOptions } from "@/lib/groups/projects"
import type { SessionSummary } from "@/lib/types/v3"

function agent(id: string, device = "mac"): Member {
  return {
    kind: "agent",
    id,
    display_name: id,
    can_open_session: true,
    subject: { type: "aap_session", aap_session: { device_id: device, session_id: id } },
  }
}
function session(id: string, cwd: string, device = "mac"): SessionSummary {
  return {
    id,
    cwd,
    device_id: device,
    agent: "codex",
    state: "idle",
    title: id,
    pinned: false,
    unread: false,
    updated_at: "2026-12-01T00:00:00Z",
  }
}
const web = "/code/web"
const api = "/code/api"
const sessions = [session("a", web), session("b", web), session("c", api)]
const base = { deviceId: "mac", sessions, selected: [] }

describe("group project suggestions", () => {
  it("does not pick a project from device history without an agent", () => {
    const result = groupProjectOptions({
      ...base,
      members: [{ id: "me", kind: "human", display_name: "Me" }],
    })
    expect(result.defaultCwd).toBeUndefined()
    expect(result.recommended).toEqual([])
    expect(result.other).toHaveLength(2)
  })

  it("uses a shared project once and preserves its display name", () => {
    const records = [
      {
        id: "p",
        cwd: web,
        name: "Website",
        manual: true,
        pinned: true,
        archived: false,
        sort_key: "",
        created_at: "",
        updated_at: "",
      },
    ]
    const result = groupProjectOptions({ ...base, records, members: [agent("a"), agent("b")] })
    expect(result.defaultCwd).toBe(web)
    expect(result.recommended).toEqual([{ cwd: web, name: "Website", pinned: true }])
    expect(result.other.map((p) => p.cwd)).toEqual([api])
  })

  it("offers distinct projects without guessing between them", () => {
    const result = groupProjectOptions({ ...base, members: [agent("a"), agent("b"), agent("c")] })
    expect(result.defaultCwd).toBeUndefined()
    expect(result.recommended.map((p) => p.cwd).sort()).toEqual([api, web])
    expect(result.other).toEqual([])
  })

  it("never guesses by session ID or project path across devices", () => {
    const members = [agent("a"), agent("a", "other")]
    expect(commonGroupDevice(members, [])).toBeUndefined()
    const other = groupProjectOptions({
      ...base,
      members: [members[1]],
      sessions: [...sessions, session("a", web, "other")],
    })
    expect(other.recommended).toEqual([])
    expect(other.defaultCwd).toBeUndefined()
    expect(groupProjectOptions({ ...base, members }).defaultCwd).toBeUndefined()
  })

  it("uses sessions picked during group creation and tolerates an older choice without device_id", () => {
    const choice = { id: "a", device: "Mac", agent: "codex", title: "draft" }
    const selected = [{ session: { ...choice, device_id: "mac" } }]
    expect(commonGroupDevice([], selected)).toBe("mac")
    expect(groupProjectOptions({ ...base, selected }).defaultCwd).toBe(web)
    expect(groupProjectOptions({ ...base, selected: [{ session: choice }] }).recommended).toEqual([])
  })

  it("includes an explicitly browsed folder from an unsaved agent, and ignores other devices' drafts", () => {
    const create = { device_id: "mac", agent: "codex", display_name: "Test", cwd: "/code/brand-new" }
    const selected: JoinChoice[] = [{ create }]
    expect(groupProjectOptions({ ...base, selected }).defaultCwd).toBe(create.cwd)
    expect(
      groupProjectOptions({ ...base, selected: [{ create: { ...create, device_id: "other" } }] }).recommended
    ).toEqual([])
    expect(
      groupProjectOptions({ ...base, selected: [...selected, { create: { ...create, cwd: undefined } }] })
        .defaultCwd
    ).toBeUndefined()
  })

  it.each(["", "~", "/Users/user", "/scratch/session-1"])(
    "keeps %s out of automatic project suggestions",
    (cwd) => {
      const result = groupProjectOptions({
        ...base,
        sessions: [...sessions, session("temp", cwd)],
        members: [agent("temp"), agent("a")],
        tempContext: { deviceScratchRoots: { mac: "/scratch" } },
      })
      expect(result.defaultCwd).toBeUndefined()
      expect(result.recommended.map((p) => p.cwd)).toEqual([web])
    }
  )

  it("never recommends restricted, removed, missing or unbound sessions", () => {
    const members = [
      { ...agent("c"), can_open_session: false },
      agent("b"),
      agent("unknown"),
      { ...agent("a"), subject: undefined },
    ]
    const result = groupProjectOptions({
      ...base,
      members,
      sessions: sessions.map((s) => ({ ...s, archived: s.id === "b" })),
    })
    expect(result.defaultCwd).toBeUndefined()
    expect(result.recommended).toEqual([])
  })
  it("keeps archived projects out of the menu", () => {
    const records = [
      {
        id: "p",
        cwd: web,
        name: "old",
        manual: true,
        pinned: false,
        archived: true,
        sort_key: "",
        created_at: "",
        updated_at: "",
      },
    ]
    const result = groupProjectOptions({ ...base, records, members: [agent("a")] })
    expect(result.defaultCwd).toBeUndefined()
    expect(result.recommended).toEqual([])
    expect(result.other.map((p) => p.cwd)).toEqual([api])
  })
})
