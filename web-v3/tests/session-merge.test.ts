import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  applyDeviceSessionsWatchEvent,
  applySessionMergeEvent,
  createSessionMergeState,
  getMergedProjects,
  getMergedSessions,
  prependDeviceSession,
  removeDeviceSessions,
  retainDeviceSessions,
  type MergeEventSource,
} from "@/lib/mesh/session-merge"
import { TimelineStore } from "@/lib/timeline/store"
import { conversationTitle } from "@/lib/workbench/title"
import type {
  AssistantMessage,
  Control,
  DeviceSessionResult,
  Session,
  SessionListPayload,
  SessionSummary,
  UserMessage,
} from "@/lib/types/v3"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixturePath = path.resolve(root, "../contracts/aa-v3/session-merge-vectors.json")

interface FixtureCase {
  name: string
  initial_cache: Record<string, SessionListPayload>
  local_e2ee_devices: string[]
  events: { source: MergeEventSource; result: DeviceSessionResult }[]
  expected: {
    session_order: string[]
    device_states: Record<
      string,
      { status: string; stale: boolean; error_code?: string }
    >
  }
}

const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  contract: string
  version: string
  cases: FixtureCase[]
}

describe("Cross-client session merge (contracts/aa-v3/session-merge-vectors.json)", () => {
  it("loads all 6 contract fixture cases", () => {
    expect(fixture.contract).toBe("aa-v3")
    expect(fixture.cases).toHaveLength(6)
  })

  for (const tc of fixture.cases) {
    it(tc.name, () => {
      let state = createSessionMergeState(tc.initial_cache)
      const localE2ee = new Set(tc.local_e2ee_devices)

      for (const ev of tc.events) {
        state = applySessionMergeEvent(state, ev, localE2ee)
      }

      const merged = getMergedSessions(state)
      expect(merged.map((s) => s.id)).toEqual(tc.expected.session_order)

      for (const [devId, expectedDev] of Object.entries(tc.expected.device_states)) {
        const actual = state.byDevice[devId]
        expect(actual, `device state for ${devId}`).toBeDefined()
        expect(actual.status).toBe(expectedDev.status)
        expect(actual.stale).toBe(expectedDev.stale)
        if (expectedDev.error_code) {
          expect(actual.error_code).toBe(expectedDev.error_code)
        }
      }
    })
  }

  it("collects deduplicated projects across merged devices", () => {
    let state = createSessionMergeState()
    state = applySessionMergeEvent(
      state,
      {
        source: "control_plane",
        result: {
          device_id: "dev-1",
          status: "ok",
          value: { projects: ["/work/alpha", "/work/alpha", "/work/beta"], sessions: [] },
        },
      },
      new Set()
    )
    expect(getMergedProjects(state).map((p) => p.name)).toEqual(["alpha", "beta"])
  })
})

describe("One device's session watch feeding the merged sidebar", () => {
  const summary = (id: string, updatedAt: string): SessionSummary => ({
    id,
    title: id,
    agent: "claude",
    device_id: "dev-1",
    cwd: "/work",
    state: "idle",
    unread: false,
    pinned: false,
    updated_at: updatedAt,
  })
  const aapSession = (id: string, updatedAt: string) =>
    ({ id, title: id, status: "idle", updated_at: updatedAt }) as Parameters<
      typeof applyDeviceSessionsWatchEvent
    >[3] extends (session: infer S) => SessionSummary
      ? S
      : never

  it("a snapshot replaces the device's sessions and keeps its projects", () => {
    const initial = createSessionMergeState({ "dev-1": { sessions: [summary("old", "2026-12-01T00:00:00Z")], projects: ["/work"] } })
    const state = applyDeviceSessionsWatchEvent(
      initial,
      "dev-1",
      { type: "sessions_snapshot", sessions: [aapSession("a", "2026-12-02T00:00:00Z")] },
      (s) => summary(s.id, s.updated_at)
    )
    expect(state.byDevice["dev-1"].sessions.map((s) => s.id)).toEqual(["a"])
    expect(state.byDevice["dev-1"].projects).toEqual(["/work"])
    expect(state.byDevice["dev-1"].status).toBe("ok")
  })

  it("an upsert adds a new session and replaces a known one", () => {
    let state = createSessionMergeState()
    state = applyDeviceSessionsWatchEvent(
      state,
      "dev-1",
      { type: "sessions_snapshot", sessions: [aapSession("a", "2026-12-02T00:00:00Z")] },
      (s) => summary(s.id, s.updated_at)
    )
    state = applyDeviceSessionsWatchEvent(
      state,
      "dev-1",
      { type: "session_upsert", session: aapSession("b", "2026-12-02T00:00:01Z") },
      (s) => summary(s.id, s.updated_at)
    )
    state = applyDeviceSessionsWatchEvent(
      state,
      "dev-1",
      { type: "session_upsert", session: { ...aapSession("a", "2026-12-02T00:00:05Z"), title: "Renamed" } },
      (s) => summary(s.id, s.updated_at)
    )
    expect(state.byDevice["dev-1"].sessions.map((s) => s.id)).toEqual(["b", "a"])
    expect(state.byDevice["dev-1"].sessions.find((s) => s.id === "a")!.updated_at).toBe("2026-12-02T00:00:05Z")
    expect(getMergedSessions(state).map((s) => s.id)).toEqual(["a", "b"])
  })

  it("prependDeviceSession puts a newly created session first for its device only and never pins it", () => {
    const initial = createSessionMergeState({
      "dev-1": {
        projects: ["/work/a"],
        sessions: [summary("older", "2026-12-01T00:00:00Z")],
      },
      "dev-2": {
        projects: ["/work/other"],
        sessions: [{ ...summary("other", "2026-12-02T00:00:00Z"), device_id: "dev-2", cwd: "/work/other" }],
      },
    })
    const next = prependDeviceSession(initial, {
      id: "fresh",
      title: "Fresh",
      agent: "claude",
      device_id: "dev-1",
      cwd: "/work/a",
      state: "running",
      unread: false,
      pinned: true, // must be forced to false
      updated_at: "2026-12-08T01:00:00.000Z",
    })
    expect(next.byDevice["dev-1"].sessions.map((s) => s.id)).toEqual(["fresh", "older"])
    expect(next.byDevice["dev-1"].sessions[0].pinned).toBe(false)
    expect(next.byDevice["dev-2"]).toBe(initial.byDevice["dev-2"])
  })

  it.each(["Untitled session", "New conversation", "新对话", ""])("keeps the preview local until the agent replaces %j", (placeholder) => {
    const raw = { ...summary("a", "2026-12-01T00:00:00Z"), title: placeholder }
    let state = prependDeviceSession(createSessionMergeState(), raw, "用户首句")
    state = applySessionMergeEvent(state, {
      source: "client_tunnel", result: {
        status: "ok", device_id: "dev-1", value: { projects: [], sessions: [raw] },
      },
    }, new Set())
    const update = (title: string) => {
      state = applyDeviceSessionsWatchEvent(state, "dev-1", {
        type: "session_upsert", session: { ...aapSession(raw.id, raw.updated_at), title },
      }, (s) => ({ ...raw, title: s.title }))
    }
    update(placeholder)
    expect(state.byDevice["dev-1"].sessions[0].title).toBe(placeholder)
    expect(getMergedSessions(state)[0].title).toBe("用户首句")
    expect(conversationTitle(placeholder, getMergedSessions(state)[0].title)).toBe("用户首句")
    expect(conversationTitle("正式标题", "用户首句")).toBe("正式标题")
    update("正式标题")
    expect(getMergedSessions(state)[0].title).toBe("正式标题")
    expect(conversationTitle(placeholder, getMergedSessions(state)[0].title)).toBe("正式标题")
    update("新对话")
    expect(getMergedSessions(state)[0].title).toBe("新对话")
  })

  it("drops the preview even if the user chooses a name that looks like a placeholder", () => {
    const raw = { ...summary("a", "2026-12-01T00:00:00Z"), title: "Untitled session" }
    const initial = prependDeviceSession(createSessionMergeState(), raw, "用户首句")
    const renamed = applyDeviceSessionsWatchEvent(initial, "dev-1", {
      type: "session_upsert", session: { ...aapSession(raw.id, raw.updated_at), title: "新对话" },
    }, (s) => ({ ...raw, title: s.title }))
    expect(getMergedSessions(renamed)[0].title).toBe("新对话")
  })

  it("a title published before create returns takes precedence over a local preview", () => {
    const raw = { ...summary("a", "2026-12-01T00:00:00Z"), title: "正式标题" }
    const initial = createSessionMergeState({ "dev-1": { projects: [], sessions: [raw] } })
    const next = prependDeviceSession(initial, { ...raw, title: "新对话" }, "用户首句")
    expect(getMergedSessions(next)[0].title).toBe("正式标题")
    expect(getMergedSessions(prependDeviceSession(initial, { ...raw, title: "" }))[0].title).toBe("正式标题")
    expect(getMergedSessions(prependDeviceSession(initial, raw, "用户首句"))[0].title).toBe("正式标题")
  })

  it("a delete drops only that session", () => {
    let state = createSessionMergeState()
    state = applyDeviceSessionsWatchEvent(
      state,
      "dev-1",
      { type: "sessions_snapshot", sessions: [aapSession("a", "2026-12-02T00:00:00Z"), aapSession("b", "2026-12-02T00:00:01Z")] },
      (s) => summary(s.id, s.updated_at)
    )
    state = applyDeviceSessionsWatchEvent(state, "dev-1", { type: "session_deleted", session_id: "a" }, (s) =>
      summary(s.id, s.updated_at)
    )
    expect(state.byDevice["dev-1"].sessions.map((s) => s.id)).toEqual(["b"])
  })

  it("does not touch another device's slice", () => {
    const initial = createSessionMergeState({ "dev-2": { sessions: [summary("other", "2026-12-01T00:00:00Z")], projects: [] } })
    const state = applyDeviceSessionsWatchEvent(
      initial,
      "dev-1",
      { type: "sessions_snapshot", sessions: [] },
      (s) => summary(s.id, s.updated_at)
    )
    expect(state.byDevice["dev-2"].sessions.map((s) => s.id)).toEqual(["other"])
    expect(state.byDevice["dev-1"].sessions).toEqual([])
  })

  it("normalizes JSON-serialized, Python-repr, or object agent refs from control-plane fanout summaries", () => {
    const state = applySessionMergeEvent(
      createSessionMergeState(),
      {
        source: "control_plane",
        result: {
          device_id: "dev-1",
          status: "ok",
          value: {
            projects: [],
            sessions: [
              {
                ...summary("s1", "2026-12-01T00:00:00Z"),
                agent: '{"id":"antigravity","title":"Antigravity"}',
              },
              {
                ...summary("s2", "2026-12-01T00:00:00Z"),
                agent: { id: "claude", title: "Claude Code" } as unknown as string,
              },
              {
                ...summary("s3", "2026-12-01T00:00:00Z"),
                agent: "{'id': 'antigravity', 'title': 'Antigravity', 'version': '1.5.25'}",
              },
            ],
          },
        },
      },
      new Set()
    )
    expect(state.byDevice["dev-1"].sessions.map((s) => s.agent)).toEqual(["antigravity", "claude", "antigravity"])
  })
})

describe("TimelineStore snapshot, message upsert, optimistic outgoing & head trim", () => {
  const sampleSession: Session = {
    id: "sess-1",
    title: "Test Session",
    agent: "claude",
    device: { id: "dev-1", name: "MacBook" },
    cwd: "/work/repo",
    created_at: "2026-11-22T00:00:00Z",
    updated_at: "2026-11-22T00:00:00Z",
    message_count: 2,
    config: [],
  }

  const idleControl: Control = {
    state: "idle",
    steer: "interrupt",
    pending: [],
    queued: [],
  }

  it("replaces whole items by id, deduplicates optimistic outgoing, and trims on turn boundaries", () => {
    const store = new TimelineStore()

    const optimistic: UserMessage = {
      id: "client-1",
      seq: Number.MAX_SAFE_INTEGER,
      done: true,
      role: "user",
      client_msg_id: "client-1",
      created_at: "2026-11-22T00:00:00Z",
      parts: [{ type: "text", text: "Hello" }],
    }
    store.addOutgoing(optimistic)
    expect(store.snapshot().outgoing).toHaveLength(1)

    const committedUser: UserMessage = {
      id: "m-1",
      seq: 1,
      done: true,
      role: "user",
      client_msg_id: "client-1",
      created_at: "2026-11-22T00:00:01Z",
      parts: [{ type: "text", text: "Hello" }],
    }
    const streamingReply: AssistantMessage = {
      id: "m-2",
      seq: 2,
      done: false,
      role: "assistant",
      turn_id: "m-1",
      created_at: "2026-11-22T00:00:02Z",
      parts: [{ type: "text", text: "Thinking..." }],
    }

    store.apply({
      type: "snapshot",
      session: sampleSession,
      messages: [committedUser, streamingReply],
      has_more: false,
      control: { ...idleControl, state: "running" },
    })

    expect(store.snapshot().outgoing).toHaveLength(0)
    expect(store.snapshot().messages).toHaveLength(2)

    // Whole-item replacement via canonical `message` event
    store.apply({
      type: "message",
      message: {
        ...streamingReply,
        done: true,
        parts: [{ type: "text", text: "All done!" }],
      },
    })

    expect(store.snapshot().messages).toHaveLength(2)
    const latest = store.snapshot().messages[1] as AssistantMessage
    expect(latest.done).toBe(true)
    expect(latest.parts[0]).toEqual({ type: "text", text: "All done!" })
  })
})

describe("session-merge phantom device pruning", () => {
  it("drops vanished devices via removeDeviceSessions and retainDeviceSessions", () => {
    const state = createSessionMergeState({
      "dev-keep": {
        projects: ["/work/a"],
        sessions: [
          {
            id: "codex:s1",
            title: "Keep",
            agent: "codex",
            device_id: "dev-keep",
            cwd: "/work/a",
            state: "idle",
            unread: false,
            pinned: false,
            updated_at: "2026-12-01T00:00:00Z",
          },
        ],
      },
      "dev-ghost": {
        projects: ["/work/b"],
        sessions: [
          {
            id: "codex:s2",
            title: "Ghost",
            agent: "codex",
            device_id: "dev-ghost",
            cwd: "/work/b",
            state: "idle",
            unread: false,
            pinned: false,
            updated_at: "2026-12-02T00:00:00Z",
          },
        ],
      },
    })

    const removed = removeDeviceSessions(state, "dev-ghost")
    expect(getMergedSessions(removed).map((s) => s.device_id)).toEqual(["dev-keep"])
    expect(removeDeviceSessions(removed, "dev-missing")).toBe(removed)

    const retained = retainDeviceSessions(state, new Set(["dev-keep"]))
    expect(getMergedSessions(retained).map((s) => s.device_id)).toEqual(["dev-keep"])
    expect(retainDeviceSessions(retained, new Set(["dev-keep"]))).toBe(retained)
  })
})
