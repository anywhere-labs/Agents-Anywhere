// Cross-client multi-device session merger strictly implementing all 5 rules in
// contracts/aa-v3/1.0/README.md and verified against contracts/aa-v3/1.0/fixtures/session-merge.json.

import type { AapSession, SessionsWatchEvent } from "@/lib/aap/web-client"
import { isInitialTitle } from "@/lib/workbench/title"
import type {
  DeviceResultStatus,
  DeviceSessionResult,
  SessionListPayload,
  SessionSummary,
} from "@/lib/types/v3"

export type MergeEventSource = "control_plane" | "client_tunnel"

type TitlePreview = { placeholder: string; preview: string }

export interface DeviceMergeState {
  status: DeviceResultStatus
  stale: boolean
  error_code?: string
  error_message?: string
  projects: string[]
  sessions: SessionSummary[]
  /** Local first lines for just-created chats, kept out of session metadata and the offline cache. */
  titlePreviews?: ReadonlyMap<string, TitlePreview>
}

export interface SessionMergeState {
  byDevice: Record<string, DeviceMergeState>
}

export function normalizeSessionAgentId(raw: unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as { id?: unknown }
        if (typeof parsed?.id === "string" && parsed.id) return parsed.id
      } catch {
        // Control plane (Python) may stringify an AAP AgentRef dict with single quotes:
        // "{'id': 'antigravity', 'title': 'Antigravity', ...}".
        const pyMatch = /['"]id['"]\s*:\s*['"]([^'"]+)['"]/.exec(trimmed)
        if (pyMatch?.[1]) return pyMatch[1]
      }
    }
    return raw
  }
  if (raw && typeof raw === "object" && "id" in raw && typeof (raw as { id?: unknown }).id === "string") {
    return (raw as { id: string }).id
  }
  return ""
}

function normalizeSummary(session: SessionSummary): SessionSummary {
  const agent = normalizeSessionAgentId(session.agent)
  return agent === session.agent ? session : { ...session, agent }
}

function stringListEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function pendingInteractionsEqual(
  a: SessionSummary["pending_interactions"],
  b: SessionSummary["pending_interactions"]
): boolean {
  const la = a?.length ?? 0
  const lb = b?.length ?? 0
  if (la !== lb) return false
  if (la === 0) return true
  for (let i = 0; i < la; i++) {
    const pa = a![i]!
    const pb = b![i]!
    if (
      pa.id !== pb.id ||
      pa.role !== pb.role ||
      pa.blocking !== pb.blocking ||
      pa.title !== pb.title ||
      pa.created_at !== pb.created_at
    ) {
      return false
    }
  }
  return true
}

/**
 * Compare all conversation-list-visible fields of two `SessionSummary` items.
 * Intentionally ignores `layout` (side-panel tab state is synced per-conversation via `aap.v1.Sessions/watch`)
 * so clicking, switching, or closing side-panel tabs never churns global session lists.
 */
export function sessionSummaryListEqual(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.agent === b.agent &&
    a.device_id === b.device_id &&
    a.cwd === b.cwd &&
    a.state === b.state &&
    a.unread === b.unread &&
    a.pinned === b.pinned &&
    Boolean(a.archived) === Boolean(b.archived) &&
    Boolean(a.hidden) === Boolean(b.hidden) &&
    (a.sort_key ?? "") === (b.sort_key ?? "") &&
    (a.last_actor_role ?? null) === (b.last_actor_role ?? null) &&
    (a.last_actor_user_id ?? null) === (b.last_actor_user_id ?? null) &&
    (a.last_interrupted_at ?? null) === (b.last_interrupted_at ?? null) &&
    (a.forked_from ?? null) === (b.forked_from ?? null) &&
    pendingInteractionsEqual(a.pending_interactions, b.pending_interactions) &&
    a.updated_at === b.updated_at
  )
}

function sessionListEqual(a: readonly SessionSummary[], b: readonly SessionSummary[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sessionSummaryListEqual(a[i]!, b[i]!)) return false
  }
  return true
}

function titlePreviewsEqual(
  a: ReadonlyMap<string, TitlePreview> | undefined,
  b: ReadonlyMap<string, TitlePreview> | undefined
): boolean {
  const sa = a?.size ?? 0
  const sb = b?.size ?? 0
  if (sa !== sb) return false
  if (sa === 0) return true
  for (const [k, va] of a!) {
    const vb = b?.get(k)
    if (!vb || va.placeholder !== vb.placeholder || va.preview !== vb.preview) return false
  }
  return true
}

function retainTitlePreviews(prev: DeviceMergeState | undefined, sessions: SessionSummary[]) {
  if (!prev?.titlePreviews?.size) return {}
  const titlePreviews = new Map<string, TitlePreview>()
  for (const session of sessions) {
    const entry = prev.titlePreviews.get(session.id)
    if (entry && session.title === entry.placeholder) titlePreviews.set(session.id, entry)
  }
  return titlePreviews.size ? { titlePreviews } : {}
}

export function createSessionMergeState(
  initialCache: Record<string, SessionListPayload> = {}
): SessionMergeState {
  const byDevice: Record<string, DeviceMergeState> = {}
  for (const [deviceId, payload] of Object.entries(initialCache)) {
    byDevice[deviceId] = {
      status: "offline",
      stale: true,
      projects: [...payload.projects],
      sessions: payload.sessions.map(normalizeSummary),
    }
  }
  return { byDevice }
}

/** Drop a vanished or untrusted device's sessions/projects from mergeState. */
export function removeDeviceSessions(
  state: SessionMergeState,
  deviceId: string
): SessionMergeState {
  if (!(deviceId in state.byDevice)) return state
  const next = { ...state.byDevice }
  delete next[deviceId]
  return { byDevice: next }
}

/** Keep only devices present in `validDeviceIds`, pruning phantom cached devices. */
export function retainDeviceSessions(
  state: SessionMergeState,
  validDeviceIds: ReadonlySet<string>
): SessionMergeState {
  let changed = false
  const next: Record<string, DeviceMergeState> = {}
  for (const [deviceId, slice] of Object.entries(state.byDevice)) {
    if (validDeviceIds.has(deviceId)) {
      next[deviceId] = slice
    } else {
      changed = true
    }
  }
  return changed ? { byDevice: next } : state
}

/**
 * Apply one control-plane fanout result or encrypted-device client-tunnel result.
 * Pure & immutable: returns a new state snapshot.
 */
export function applySessionMergeEvent(
  state: SessionMergeState,
  event: { source: MergeEventSource; result: DeviceSessionResult },
  localE2eeDevices: ReadonlySet<string>
): SessionMergeState {
  const { source, result } = event
  const deviceId = result.device_id
  const prev = state.byDevice[deviceId]
  const isLocallyLocked = localE2eeDevices.has(deviceId)

  // Rule 4: Locally pinned E2EE device NEVER accepts plaintext control-plane results!
  if (source === "control_plane" && isLocallyLocked && result.status === "ok") {
    return {
      byDevice: {
        ...state.byDevice,
        [deviceId]: {
          status: "error",
          stale: true,
          error_code: "e2e_required_locally",
          error_message: "This device is locally locked to end-to-end encryption.",
          projects: prev ? [...prev.projects] : [],
          sessions: prev ? [...prev.sessions] : [],
          titlePreviews: prev?.titlePreviews,
        },
      },
    }
  }

  // Rule 2: Control-plane `status: "encrypted"` marker must NEVER wipe client-side tunnel state or cache.
  if (source === "control_plane" && result.status === "encrypted") {
    if (prev) return state
    return {
      byDevice: {
        ...state.byDevice,
        [deviceId]: {
          status: "encrypted",
          stale: true,
          projects: [],
          sessions: [],
        },
      },
    }
  }

  // Rule 1: `status: "ok"` replaces the entire device slice (sessions + projects).
  if (result.status === "ok" && result.value) {
    const nextSessions = result.value.sessions.map(normalizeSummary)
    const nextTitlePreviews = retainTitlePreviews(prev, nextSessions)
    if (
      prev &&
      prev.status === "ok" &&
      !prev.stale &&
      !prev.error_code &&
      !prev.error_message &&
      stringListEqual(prev.projects, result.value.projects) &&
      sessionListEqual(prev.sessions, nextSessions) &&
      titlePreviewsEqual(prev.titlePreviews, nextTitlePreviews.titlePreviews)
    ) {
      return state
    }
    return {
      byDevice: {
        ...state.byDevice,
        [deviceId]: {
          status: "ok",
          stale: false,
          projects: [...result.value.projects],
          sessions: nextSessions,
          ...nextTitlePreviews,
        },
      },
    }
  }

  // Rule 3: Non-ok (`offline`, `timeout`, `error`, or client-side `encrypted`) preserves cached sessions as stale.
  if (
    prev &&
    prev.status === result.status &&
    prev.stale &&
    (prev.error_code ?? undefined) === (result.error?.code ?? undefined) &&
    (prev.error_message ?? undefined) === (result.error?.message ?? undefined)
  ) {
    return state
  }
  return {
    byDevice: {
      ...state.byDevice,
      [deviceId]: {
        status: result.status,
        stale: true,
        ...(result.error?.code ? { error_code: result.error.code } : {}),
        ...(result.error?.message ? { error_message: result.error.message } : {}),
        projects: prev ? [...prev.projects] : [],
        sessions: prev ? [...prev.sessions] : [],
        titlePreviews: prev?.titlePreviews,
      },
    },
  }
}

/**
 * One device's live session list (`aap.v1.Sessions/watch_sessions`): a snapshot replaces its slice, an upsert adds or
 * replaces one session, a delete drops one. Its projects stay as last read — sessions carry their own `cwd`.
 * Returns `state` unchanged when nothing list-visible changed so identical reconnect snapshots, no-op upserts,
 * or side-panel layout mutations never trigger downstream list re-renders.
 */
export function applyDeviceSessionsWatchEvent(
  state: SessionMergeState,
  deviceId: string,
  event: SessionsWatchEvent,
  toSummary: (session: AapSession) => SessionSummary
): SessionMergeState {
  const prev = state.byDevice[deviceId]
  const base = prev?.sessions ?? []
  const sliceAlreadyOk = Boolean(prev && prev.status === "ok" && !prev.stale && !prev.error_code && !prev.error_message)
  let sessions: SessionSummary[]
  if (event.type === "sessions_snapshot") {
    sessions = event.sessions.map(toSummary)
    const nextTitlePreviews = retainTitlePreviews(prev, sessions)
    if (
      sliceAlreadyOk &&
      sessionListEqual(base, sessions) &&
      titlePreviewsEqual(prev?.titlePreviews, nextTitlePreviews.titlePreviews)
    ) {
      return state
    }
    return {
      byDevice: {
        ...state.byDevice,
        [deviceId]: {
          status: "ok",
          stale: false,
          projects: prev?.projects ?? [],
          sessions,
          ...nextTitlePreviews,
        },
      },
    }
  } else if (event.type === "session_deleted") {
    const idx = base.findIndex((s) => s.id === event.session_id)
    if (idx < 0 && sliceAlreadyOk) return state
    sessions = idx < 0 ? base : base.filter((s) => s.id !== event.session_id)
  } else {
    const next = toSummary(event.session)
    const idx = base.findIndex((s) => s.id === next.id)
    if (idx >= 0) {
      const existing = base[idx]!
      const unchanged = sessionSummaryListEqual(existing, next)
      const nextTitlePreviews = retainTitlePreviews(prev, unchanged ? base : base.map((s, i) => (i === idx ? next : s)))
      if (
        sliceAlreadyOk &&
        unchanged &&
        titlePreviewsEqual(prev?.titlePreviews, nextTitlePreviews.titlePreviews)
      ) {
        return state
      }
      sessions = base.map((s, i) => (i === idx ? next : s))
    } else {
      sessions = [next, ...base]
    }
  }
  return {
    byDevice: {
      ...state.byDevice,
      [deviceId]: {
        status: "ok",
        stale: false,
        projects: prev?.projects ?? [],
        sessions,
        ...retainTitlePreviews(prev, sessions),
      },
    },
  }
}

/** Insert a newly created session at the head of its device's local list without touching other devices. */
export function prependDeviceSession(
  state: SessionMergeState,
  session: SessionSummary,
  previewTitle?: string
): SessionMergeState {
  const next = normalizeSummary({ ...session, pinned: false })
  const prev = state.byDevice[next.device_id]
  const base = prev?.sessions ?? []
  const titlePreviews = new Map(prev?.titlePreviews)
  titlePreviews.delete(next.id)
  if (isInitialTitle(next.title)) {
    // A fast agent can publish its title before the create RPC returns.
    const known = base.find((s) => s.id === next.id)
    if (known && !isInitialTitle(known.title)) next.title = known.title
    else if (previewTitle) titlePreviews.set(next.id, { placeholder: next.title, preview: previewTitle })
  }
  const projects =
    next.cwd && !(prev?.projects ?? []).includes(next.cwd)
      ? [...(prev?.projects ?? []), next.cwd]
      : [...(prev?.projects ?? [])]
  return {
    byDevice: {
      ...state.byDevice,
      [next.device_id]: {
        status: prev?.status ?? "ok",
        stale: prev?.stale ?? false,
        ...(prev?.error_code ? { error_code: prev.error_code } : {}),
        ...(prev?.error_message ? { error_message: prev.error_message } : {}),
        projects,
        sessions: [next, ...base.filter((s) => s.id !== next.id)],
        ...(titlePreviews.size ? { titlePreviews } : {}),
      },
    },
  }
}

/** Optimistically patch metadata fields (such as `archived`, `pinned`, `unread`, or `title`) on a single session. */
export function patchDeviceSessionMeta(
  state: SessionMergeState,
  deviceId: string,
  sessionId: string,
  patch: Partial<Pick<SessionSummary, "archived" | "pinned" | "unread" | "title">>
): SessionMergeState {
  const prev = state.byDevice[deviceId]
  if (!prev) return state
  let changed = false
  const sessions = prev.sessions.map((s) => {
    if (s.id !== sessionId) return s
    const next = { ...s, ...patch }
    if (sessionSummaryListEqual(s, next)) return s
    changed = true
    return next
  })
  if (!changed) return state
  let nextTitlePreviews = prev.titlePreviews
  if (patch.title !== undefined && prev.titlePreviews?.has(sessionId)) {
    const copy = new Map(prev.titlePreviews)
    copy.delete(sessionId)
    nextTitlePreviews = copy.size ? copy : undefined
  }
  return {
    byDevice: {
      ...state.byDevice,
      [deviceId]: {
        ...prev,
        sessions,
        ...(nextTitlePreviews ? { titlePreviews: nextTitlePreviews } : { titlePreviews: undefined }),
      },
    },
  }
}

/**
 * Optimistically assign strictly ordered temporary `sort_key`s for `orderedSessionIds` on one device
 * so dragging a conversation inside a project updates at 0ms without snapping back before RPC commit.
 */
export function reorderDeviceSessionsOptimistic(
  state: SessionMergeState,
  deviceId: string,
  orderedSessionIds: readonly string[]
): SessionMergeState {
  const prev = state.byDevice[deviceId]
  if (!prev || orderedSessionIds.length === 0) return state
  const rank = new Map<string, string>()
  for (let i = 0; i < orderedSessionIds.length; i += 1) {
    const id = orderedSessionIds[i]
    if (!id || rank.has(id)) continue
    // Zero-padded ASCII keys strictly ordered by index (`00001`, `00002`, ...) matching `compareSortKey`.
    rank.set(id, String(i + 1).padStart(5, "0"))
  }
  if (rank.size === 0) return state
  let changed = false
  const sessions = prev.sessions.map((s) => {
    const nextKey = rank.get(s.id)
    if (!nextKey || s.sort_key === nextKey) return s
    changed = true
    return { ...s, sort_key: nextKey }
  })
  if (!changed) return state
  return {
    byDevice: {
      ...state.byDevice,
      [deviceId]: {
        ...prev,
        sessions,
      },
    },
  }
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * Rule 5 global sort:
 *   1. pinned === true before pinned === false
 *   2. updated_at descending (RFC 3339 instant)
 *   3. device_id ascending (ASCII)
 *   4. id ascending (ASCII)
 */
export function getMergedSessions(state: SessionMergeState): SessionSummary[] {
  const all: SessionSummary[] = []
  for (const slice of Object.values(state.byDevice)) {
    for (const session of slice.sessions) {
      const preview = slice.titlePreviews?.get(session.id)?.preview
      all.push(preview ? { ...session, title: preview } : session)
    }
  }
  return all.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    const ta = Date.parse(a.updated_at)
    const tb = Date.parse(b.updated_at)
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return tb - ta
    }
    const isoCmp = compareAscii(b.updated_at, a.updated_at)
    if (isoCmp !== 0) return isoCmp
    const devCmp = compareAscii(a.device_id, b.device_id)
    if (devCmp !== 0) return devCmp
    return compareAscii(a.id, b.id)
  })
}

export function getMergedProjects(
  state: SessionMergeState
): { device_id: string; cwd: string; name: string }[] {
  const out: { device_id: string; cwd: string; name: string }[] = []
  const seen = new Set<string>()
  for (const [deviceId, slice] of Object.entries(state.byDevice)) {
    for (const cwd of slice.projects) {
      const key = `${deviceId}::${cwd}`
      if (seen.has(key)) continue
      seen.add(key)
      const name = cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd
      out.push({ device_id: deviceId, cwd, name })
    }
  }
  return out.sort((a, b) => compareAscii(a.name, b.name) || compareAscii(a.device_id, b.device_id))
}
