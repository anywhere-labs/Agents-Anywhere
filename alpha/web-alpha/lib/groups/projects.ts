import type { JoinChoice, Member } from "@/lib/groups/model"
import type { ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import {
  deviceProjects,
  explicitProjectCwdSet,
  isHomeDirectory,
  isSessionHiddenByMeta,
  resolveProjectCwd,
  type SortMode,
  type TemporarySessionContext,
} from "@/lib/workbench/tree"

// Missing access or a legacy session without a device ID counts as unknown, never as a match.
function groupSources(members: readonly Member[], selected: readonly JoinChoice[]) {
  const current = members
    .filter((m) => m.kind === "agent")
    .map((m) => (m.can_open_session && m.subject?.type === "aap_session" ? m.subject.aap_session : null))
  const pending = selected.map((choice) =>
    "session" in choice
      ? { device_id: choice.session.device_id, session_id: choice.session.id }
      : choice.create
  )
  return [...current, ...pending]
}

export function commonGroupDevice(members: readonly Member[] = [], selected: readonly JoinChoice[]) {
  const ids = new Set(groupSources(members, selected).map((s) => s?.device_id))
  return ids.size === 1 ? ids.values().next().value : undefined
}

export function groupProjectOptions({
  deviceId,
  members = [],
  selected,
  sessions,
  records,
  tempContext,
  sortMode,
  pick,
}: {
  deviceId: string
  members?: readonly Member[]
  selected: readonly JoinChoice[]
  sessions: readonly SessionSummary[]
  records?: readonly ProjectRecordView[]
  tempContext?: TemporarySessionContext
  sortMode?: SortMode
  pick?: string | null
}) {
  const local = sessions.filter((s) => s.device_id === deviceId && !isSessionHiddenByMeta(s))
  const byId = new Map(local.map((s) => [s.id, s]))
  const explicitManualCwds = explicitProjectCwdSet(records)
  const project = (session?: { agent: string; cwd?: string }) => {
    if (!session?.cwd) return null
    const cwd = resolveProjectCwd(session.cwd, {
      deviceId,
      agent: session.agent,
      tempContext,
      explicitManualCwds,
    })
    return isHomeDirectory(cwd) ? null : cwd
  }

  const extra: string[] = pick ? [pick] : []
  // Keep nulls: a temporary, inaccessible or other-device session prevents an automatic selection.
  const paths = groupSources(members, selected).map((source) => {
    if (source?.device_id !== deviceId) return null
    if ("session_id" in source) return project(byId.get(source.session_id))
    // A folder just picked for another draft may not have a session yet.
    const cwd = project(source)
    if (cwd) extra.push(cwd)
    return cwd
  })
  const inGroup = new Set(paths)
  const options = deviceProjects(local, extra, records, tempContext, { deviceId, sortMode })
  const recommended = options.filter((p) => inGroup.has(p.cwd))
  const other = options.filter((p) => !inGroup.has(p.cwd))
  const defaultCwd = inGroup.size === 1 ? recommended[0]?.cwd : undefined
  return { recommended, other, defaultCwd }
}
