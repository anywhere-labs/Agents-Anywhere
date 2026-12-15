import { describe, expect, it } from "vitest"

import {
  applyDeviceSessionsWatchEvent,
  applySessionMergeEvent,
  createSessionMergeState,
  patchDeviceSessionMeta,
  prependDeviceSession,
  sessionSummaryListEqual,
} from "@/lib/mesh/session-merge"
import {
  deviceRecordVisuallyEqual,
  mergeCloudDeviceUpsert,
  projectRecordsEqual,
  reconcileCloudDeviceList,
} from "@/lib/workbench/device-sync"
import type { DeviceRecord, ProjectRecordView, SessionSummary } from "@/lib/types/v3"

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev-1",
    name: "mac",
    color: "blue",
    platform: "macos",
    connector_version: "3.0.0-beta.8",
    mode_hint: "normal",
    presence: "online",
    created_at: "2026-12-01T00:00:00.000Z",
    last_seen_at: "2026-12-15T10:00:00.000Z",
    summary: { runtimes: ["claude"], active_sessions: 1, pending_approvals: 0 },
    e2e_public_key_hint: null,
    ...overrides,
  }
}

function makeProject(overrides: Partial<ProjectRecordView> = {}): ProjectRecordView {
  return {
    id: "proj-1",
    cwd: "/work/repo",
    name: "repo",
    pinned: false,
    sort_key: "a",
    archived: false,
    manual: true,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-15T10:00:00.000Z",
    ...overrides,
  }
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "claude:s1",
    title: "Refactor auth",
    agent: "claude",
    device_id: "dev-1",
    cwd: "/work/repo",
    state: "idle",
    unread: false,
    pinned: false,
    archived: false,
    hidden: false,
    sort_key: "a",
    updated_at: "2026-12-15T10:00:00.000Z",
    ...overrides,
  }
}

describe("Device list heartbeat deduplication (device-sync)", () => {
  it("ignores volatile last_seen_at and summary ticks in mergeCloudDeviceUpsert", () => {
    const dev1 = makeDevice()
    const dev2 = makeDevice({ id: "dev-2", name: "windows", platform: "windows" })
    const prev = [dev1, dev2]

    const heartbeat = makeDevice({
      last_seen_at: "2026-12-15T10:00:20.000Z",
      summary: { runtimes: ["claude", "codex"], active_sessions: 3, pending_approvals: 1 },
    })

    const next = mergeCloudDeviceUpsert(prev, heartbeat)
    expect(next).toBe(prev)
    expect(deviceRecordVisuallyEqual(dev1, heartbeat)).toBe(true)
  })

  it("returns a new list only when a visible device attribute changes", () => {
    const dev1 = makeDevice()
    const dev2 = makeDevice({ id: "dev-2", name: "windows", platform: "windows" })
    const prev = [dev1, dev2]

    const renamed = makeDevice({ name: "studio-mac" })
    const next = mergeCloudDeviceUpsert(prev, renamed)
    expect(next).not.toBe(prev)
    expect(next[0]?.name).toBe("studio-mac")
    expect(next[1]).toBe(dev2)
  })

  it("preserves exact array and item references in reconcileCloudDeviceList on identical snapshots", () => {
    const dev1 = makeDevice()
    const dev2 = makeDevice({ id: "dev-2", name: "windows", platform: "windows" })
    const prev = [dev1, dev2]

    const snapshot = [
      makeDevice({ last_seen_at: "2026-12-15T10:05:00.000Z" }),
      makeDevice({ id: "dev-2", name: "windows", platform: "windows", last_seen_at: "2026-12-15T10:05:00.000Z" }),
    ]
    const next = reconcileCloudDeviceList(prev, snapshot)
    expect(next).toBe(prev)

    // When only dev-2 changes presence, dev-1 keeps its exact object reference.
    const partialChange = reconcileCloudDeviceList(prev, [
      makeDevice({ last_seen_at: "2026-12-15T10:06:00.000Z" }),
      makeDevice({ id: "dev-2", name: "windows", platform: "windows", presence: "offline" }),
    ])
    expect(partialChange).not.toBe(prev)
    expect(partialChange[0]).toBe(dev1)
    expect(partialChange[1]?.presence).toBe("offline")
  })

  it("compares project lists structurally via projectRecordsEqual", () => {
    const p1 = makeProject()
    const p2 = makeProject({ id: "proj-2", cwd: "/work/app", name: "app" })
    expect(projectRecordsEqual([p1, p2], [makeProject(), makeProject({ id: "proj-2", cwd: "/work/app", name: "app" })])).toBe(true)
    expect(projectRecordsEqual([p1, p2], [p1, makeProject({ id: "proj-2", cwd: "/work/app", name: "renamed" })])).toBe(false)
    expect(projectRecordsEqual(undefined, [])).toBe(false)
  })
})

describe("Session merge no-op and layout-only deduplication (session-merge)", () => {
  const aapOf = (s: SessionSummary) =>
    ({ id: s.id, title: s.title, status: s.state, updated_at: s.updated_at }) as Parameters<
      typeof applyDeviceSessionsWatchEvent
    >[3] extends (session: infer T) => SessionSummary
      ? T
      : never

  it("returns the exact previous SessionMergeState on identical watch_sessions snapshots and upserts", () => {
    const s1 = makeSummary()
    const s2 = makeSummary({ id: "codex:s2", agent: "codex", title: "Fix CI" })
    const initial = applyDeviceSessionsWatchEvent(
      createSessionMergeState(),
      "dev-1",
      { type: "sessions_snapshot", sessions: [aapOf(s1), aapOf(s2)] },
      (raw) => (raw.id === s1.id ? makeSummary() : makeSummary({ id: "codex:s2", agent: "codex", title: "Fix CI" }))
    )

    // Identical reconnect snapshot -> exact same reference.
    const afterSameSnapshot = applyDeviceSessionsWatchEvent(
      initial,
      "dev-1",
      { type: "sessions_snapshot", sessions: [aapOf(s1), aapOf(s2)] },
      (raw) => (raw.id === s1.id ? makeSummary() : makeSummary({ id: "codex:s2", agent: "codex", title: "Fix CI" }))
    )
    expect(afterSameSnapshot).toBe(initial)

    // Side-panel tab layout change only -> exact same reference (does not churn conversation lists).
    const withNewLayout = makeSummary({
      layout: {
        revision: 4,
        tabs: [{ id: "file:1", kind: "file", path: "/work/repo/README.md" }],
      },
    })
    expect(sessionSummaryListEqual(s1, withNewLayout)).toBe(true)
    const afterLayoutUpsert = applyDeviceSessionsWatchEvent(
      initial,
      "dev-1",
      { type: "session_upsert", session: aapOf(withNewLayout) },
      () => withNewLayout
    )
    expect(afterLayoutUpsert).toBe(initial)

    // Deleting a non-existent session -> exact same reference.
    const afterNoopDelete = applyDeviceSessionsWatchEvent(
      initial,
      "dev-1",
      { type: "session_deleted", session_id: "unknown:id" },
      () => s1
    )
    expect(afterNoopDelete).toBe(initial)

    // Genuine title change -> returns new state.
    const renamed = makeSummary({ title: "Auth refactor v2" })
    const afterRename = applyDeviceSessionsWatchEvent(
      initial,
      "dev-1",
      { type: "session_upsert", session: aapOf(renamed) },
      () => renamed
    )
    expect(afterRename).not.toBe(initial)
    expect(afterRename.byDevice["dev-1"]?.sessions[0]?.title).toBe("Auth refactor v2")
  })

  it("returns the exact previous SessionMergeState on identical control-plane/tunnel refresh results", () => {
    const s1 = makeSummary()
    const state1 = applySessionMergeEvent(
      createSessionMergeState(),
      {
        source: "client_tunnel",
        result: { device_id: "dev-1", status: "ok", value: { projects: ["/work/repo"], sessions: [s1] } },
      },
      new Set()
    )
    const state2 = applySessionMergeEvent(
      state1,
      {
        source: "client_tunnel",
        result: {
          device_id: "dev-1",
          status: "ok",
          value: { projects: ["/work/repo"], sessions: [makeSummary()] },
        },
      },
      new Set()
    )
    expect(state2).toBe(state1)

    // Repeated identical offline result also preserves exact state identity.
    const offline1 = applySessionMergeEvent(
      state1,
      { source: "client_tunnel", result: { device_id: "dev-1", status: "offline" } },
      new Set()
    )
    const offline2 = applySessionMergeEvent(
      offline1,
      { source: "client_tunnel", result: { device_id: "dev-1", status: "offline" } },
      new Set()
    )
    expect(offline2).toBe(offline1)
  })

  it("optimistically patches unread/pinned/title via patchDeviceSessionMeta and avoids no-op updates", () => {
    const created = prependDeviceSession(
      createSessionMergeState(),
      makeSummary({ title: "New conversation", unread: true, pinned: false }),
      "First prompt preview"
    )
    const read = patchDeviceSessionMeta(created, "dev-1", "claude:s1", { unread: false })
    expect(read).not.toBe(created)
    expect(read.byDevice["dev-1"]?.sessions[0]?.unread).toBe(false)

    // Repeating the same patch is a zero-allocation no-op.
    const readAgain = patchDeviceSessionMeta(read, "dev-1", "claude:s1", { unread: false })
    expect(readAgain).toBe(read)

    // Explicit rename updates title and drops the temporary first-message preview.
    const renamed = patchDeviceSessionMeta(read, "dev-1", "claude:s1", { title: "Custom title" })
    expect(renamed.byDevice["dev-1"]?.sessions[0]?.title).toBe("Custom title")
    expect(renamed.byDevice["dev-1"]?.titlePreviews).toBeUndefined()
  })
})
