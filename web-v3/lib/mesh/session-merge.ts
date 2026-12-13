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
    return {
      byDevice: {
        ...state.byDevice,
        [deviceId]: {
          status: "ok",
          stale: false,
          projects: [...result.value.projects],
          sessions: result.value.sessions.map(normalizeSummary),
          ...retainTitlePreviews(prev, result.value.sessions),
        },
      },
    }
  }

  // Rule 3: Non-ok (`offline`, `timeout`, `error`, or client-side `encrypted`) preserves cached sessions as stale.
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
 */
export function applyDeviceSessionsWatchEvent(
  state: SessionMergeState,
  deviceId: string,
  event: SessionsWatchEvent,
  toSummary: (session: AapSession) => SessionSummary
): SessionMergeState {
  const prev = state.byDevice[deviceId]
  const base = prev?.sessions ?? []
  let sessions: SessionSummary[]
  if (event.type === "sessions_snapshot") {
    sessions = event.sessions.map(toSummary)
  } else if (event.type === "session_deleted") {
    sessions = base.filter((s) => s.id !== event.session_id)
  } else {
    const next = toSummary(event.session)
    sessions = base.some((s) => s.id === next.id)
      ? base.map((s) => (s.id === next.id ? next : s))
      : [next, ...base]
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

/** Optimistically patch metadata fields (such as `archived` or `pinned`) on a single session. */
export function patchDeviceSessionMeta(
  state: SessionMergeState,
  deviceId: string,
  sessionId: string,
  patch: Partial<Pick<SessionSummary, "archived" | "pinned">>
): SessionMergeState {
  const prev = state.byDevice[deviceId]
  if (!prev) return state
  let changed = false
  const sessions = prev.sessions.map((s) => {
    if (s.id !== sessionId) return s
    changed = true
    return { ...s, ...patch }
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
