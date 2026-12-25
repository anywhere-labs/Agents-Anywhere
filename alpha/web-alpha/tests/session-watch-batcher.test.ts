import { afterEach, describe, expect, it, vi } from "vitest"

import type { AapSession, SessionsWatchEvent } from "@/lib/aap/web-client"
import {
  applyDeviceSessionsWatchEvents,
  createSessionMergeState,
  getMergedSessions,
} from "@/lib/mesh/session-merge"
import type { SessionListPayload, SessionSummary } from "@/lib/types/v3"
import { createSessionWatchBatcher } from "@/lib/workbench/session-watch-batcher"

function makeAapSession(id: string, updatedAt: string, title = id): AapSession {
  return {
    id,
    title,
    agent: { id: "claude-code", title: "Claude Code" },
    cwd: "/workspace/app",
    status: "idle",
    updated_at: updatedAt,
  } as unknown as AapSession
}

function toSummary(s: AapSession, deviceId = "dev-1"): SessionSummary {
  return {
    id: s.id,
    title: s.title ?? s.id,
    agent: typeof s.agent === "string" ? s.agent : (s.agent?.id ?? "claude-code"),
    device_id: deviceId,
    cwd: s.cwd ?? "",
    state: "idle",
    unread: false,
    pinned: false,
    updated_at: s.updated_at ?? "2026-12-25T00:00:00.000Z",
  }
}

describe("createSessionWatchBatcher & applyDeviceSessionsWatchEvents", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("coalesces rapid session_upsert bursts into 1 flush and skips IDB cache completely for local devices", () => {
    vi.useFakeTimers()
    const flushedBatches: Array<readonly SessionsWatchEvent[]> = []
    const persisted: Array<{ accountId: string; payload: SessionListPayload }> = []

    const batcher = createSessionWatchBatcher({
      isLocal: true,
      batchMs: 32,
      cacheDebounceMs: 750,
      onFlushEvents: (batch) => {
        flushedBatches.push(batch)
        return { accountId: "local", cachePayload: { projects: [], sessions: [] } }
      },
      onPersistCache: (accountId, payload) => {
        persisted.push({ accountId, payload })
      },
    })

    for (let i = 0; i < 40; i++) {
      batcher.push({
        type: "session_upsert",
        session: makeAapSession(`s-${i}`, `2026-12-25T00:00:${String(i).padStart(2, "0")}.000Z`),
      })
    }

    expect(flushedBatches).toHaveLength(0)
    vi.advanceTimersByTime(32)
    expect(flushedBatches).toHaveLength(1)
    expect(flushedBatches[0]).toHaveLength(40)

    vi.advanceTimersByTime(5_000)
    expect(persisted).toHaveLength(0)
    batcher.dispose()
  })

  it("commits sessions_snapshot immediately and debounces non-local cache persistence", () => {
    vi.useFakeTimers()
    const flushedBatches: Array<readonly SessionsWatchEvent[]> = []
    const persisted: Array<{ accountId: string; count: number }> = []

    const batcher = createSessionWatchBatcher({
      isLocal: false,
      batchMs: 32,
      cacheDebounceMs: 750,
      onFlushEvents: (batch) => {
        flushedBatches.push(batch)
        return {
          accountId: "acct-1",
          cachePayload: {
            projects: [],
            sessions: batch.map((_, idx) =>
              toSummary(makeAapSession(`snap-${flushedBatches.length}-${idx}`, "2026-12-25T00:00:00.000Z")),
            ),
          },
        }
      },
      onPersistCache: (accountId, payload) => {
        persisted.push({ accountId, count: payload.sessions.length })
      },
    })

    // Queue an upsert then receive a full snapshot — snapshot must supersede and flush synchronously.
    batcher.push({
      type: "session_upsert",
      session: makeAapSession("stale", "2026-12-25T00:00:01.000Z"),
    })
    batcher.push({
      type: "sessions_snapshot",
      sessions: [makeAapSession("a", "2026-12-25T00:00:02.000Z")],
    })
    expect(flushedBatches).toHaveLength(1)
    expect(flushedBatches[0]![0]!.type).toBe("sessions_snapshot")

    // Follow-up burst inside the 750ms debounce window produces only ONE final cache write.
    batcher.push({
      type: "session_upsert",
      session: makeAapSession("b", "2026-12-25T00:00:03.000Z"),
    })
    batcher.push({
      type: "session_upsert",
      session: makeAapSession("c", "2026-12-25T00:00:04.000Z"),
    })
    vi.advanceTimersByTime(32)
    expect(flushedBatches).toHaveLength(2)
    expect(persisted).toHaveLength(0)

    vi.advanceTimersByTime(750)
    expect(persisted).toEqual([{ accountId: "acct-1", count: 2 }])
    batcher.dispose()
  })

  it("cancels pending batch and cache timers cleanly on dispose", () => {
    vi.useFakeTimers()
    let flushes = 0
    let writes = 0

    const batcher = createSessionWatchBatcher({
      isLocal: false,
      batchMs: 32,
      cacheDebounceMs: 750,
      onFlushEvents: () => {
        flushes += 1
        return { accountId: "acct-1", cachePayload: { projects: [], sessions: [] } }
      },
      onPersistCache: () => {
        writes += 1
      },
    })

    batcher.push({
      type: "session_upsert",
      session: makeAapSession("x", "2026-12-25T00:00:01.000Z"),
    })
    batcher.dispose()
    vi.advanceTimersByTime(2_000)

    expect(flushes).toBe(0)
    expect(writes).toBe(0)
  })

  it("applyDeviceSessionsWatchEvents applies batched upserts/deletes and getMergedSessions sorts deterministically", () => {
    const initial = createSessionMergeState()
    const events: SessionsWatchEvent[] = [
      { type: "session_upsert", session: makeAapSession("s1", "2026-12-25T01:00:00.000Z", "First") },
      { type: "session_upsert", session: makeAapSession("s2", "2026-12-25T03:00:00.000Z", "Newest") },
      { type: "session_upsert", session: makeAapSession("s3", "2026-12-25T02:00:00.000Z", "Mid") },
      { type: "session_deleted", session_id: "s1" },
    ]
    const next = applyDeviceSessionsWatchEvents(initial, "dev-1", events, (s) => toSummary(s, "dev-1"))
    const merged = getMergedSessions(next)
    expect(merged.map((s) => s.id)).toEqual(["s2", "s3"])
  })
})
