// The workbench hierarchy (spec §7): Device → Persistent Project (cwd) → Conversation (with Agent icon).
// Framework-free so the sidebar, ⌘K and the device page agree on one shape.

import type { ProjectRecordView, SessionSummary } from "@/lib/types/v3"

export type SortMode = "recent" | "manual"

export interface ProjectNode {
  /** `${deviceId}:${cwd}` */
  key: string
  cwd: string
  name: string
  sessions: SessionSummary[]
  updated_at: string
}

export interface DeviceProjectGroup {
  /** Persistent project record id when registered on Connector (`aa.v3.Device/list_projects`). */
  id?: string
  /** `${deviceId}:${cwd}` */
  key: string
  cwd: string
  name: string
  pinned: boolean
  sort_key: string
  archived: boolean
  sessions: SessionSummary[]
  updated_at: string
}

export interface AgentNode {
  agent: string
  projects: ProjectNode[]
  count: number
  updated_at: string
}

const KNOWN_AGENTS: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
  pi: "Pi",
  dsh: "DSH",
  opencode: "OpenCode",
  cursor: "Cursor",
  qwen: "Qwen Code",
}

/** How an agent id reads: the device's own runtime name when known, else a known label, else the id capitalised. */
export function agentLabel(agent: string, runtimes?: { id: string; name: string }[]): string {
  const fromDevice = runtimes?.find((r) => r.id === agent)?.name
  if (fromDevice) return fromDevice
  const known = KNOWN_AGENTS[agent.toLowerCase()]
  if (known) return known
  return agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : agent
}

/** The project name for a working directory: its last path segment ("~" for a home directory). */
export function projectName(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "")
  if (!trimmed || trimmed === "~") return "~"
  if (/^(\/Users|\/home)\/[^/]+$/.test(trimmed) || /^[A-Za-z]:\\Users\\[^\\]+$/.test(trimmed)) return "~"
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/** A path with the home directory written as `~`. */
export function tildePath(path: string): string {
  return path.replace(/^(\/Users|\/home)\/[^/]+/, "~")
}

const newer = (a: string, b: string) => (a > b ? a : b)

/**
 * One device's conversations as agent → project → conversation, newest first at every level (by `updated_at`).
 * Callers drop a level when it has a single child (§2.1: "只有一个 Agent 或一个项目时省略那一级").
 */
export function buildDeviceTree(sessions: SessionSummary[]): AgentNode[] {
  const agents = new Map<string, Map<string, ProjectNode>>()
  for (const s of sessions) {
    let projects = agents.get(s.agent)
    if (!projects) agents.set(s.agent, (projects = new Map()))
    const key = `${s.device_id}:${s.cwd}`
    let project = projects.get(key)
    if (!project) {
      project = { key, cwd: s.cwd, name: projectName(s.cwd), sessions: [], updated_at: s.updated_at }
      projects.set(key, project)
    }
    project.sessions.push(s)
    project.updated_at = newer(project.updated_at, s.updated_at)
  }
  const out: AgentNode[] = []
  for (const [agent, projects] of agents) {
    const list = [...projects.values()]
    for (const p of list) p.sessions.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    list.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    out.push({
      agent,
      projects: list,
      count: list.reduce((n, p) => n + p.sessions.length, 0),
      updated_at: list.reduce((t, p) => newer(t, p.updated_at), ""),
    })
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
}

function compareSortKey(a: string | undefined, b: string | undefined): number {
  const sa = a ?? ""
  const sb = b ?? ""
  if (sa < sb) return -1
  if (sa > sb) return 1
  return 0
}

/** Sort sessions inside a project or device: pinned first, then manual `sort_key` or `updated_at` desc. */
export function sortDeviceSessions(
  sessions: readonly SessionSummary[],
  sortMode: SortMode = "recent",
  localPins?: ReadonlySet<string>
): SessionSummary[] {
  const isPinned = (s: SessionSummary) => s.pinned || Boolean(localPins?.has(sessionKey(s)))
  return sessions.toSorted((a, b) => {
    const pa = isPinned(a)
    const pb = isPinned(b)
    if (pa !== pb) return pa ? -1 : 1
    if (sortMode === "manual") {
      if (a.sort_key && b.sort_key && a.sort_key !== b.sort_key) {
        return compareSortKey(a.sort_key, b.sort_key)
      }
      if (a.sort_key && !b.sort_key) return -1
      if (!a.sort_key && b.sort_key) return 1
    }
    return b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id)
  })
}

/**
 * Spec §7 Device → Persistent Project → Session hierarchy.
 * Merges `aa.v3.Device/list_projects` records with any unrecorded session `cwd`s so both empty added folders and
 * existing conversations appear in one consistent tree.
 */
export function buildProjectGroups(
  deviceId: string,
  sessions: readonly SessionSummary[],
  records: readonly ProjectRecordView[] = [],
  sortMode: SortMode = "recent",
  localPins?: ReadonlySet<string>
): DeviceProjectGroup[] {
  const byCwd = new Map<string, DeviceProjectGroup>()
  const archivedCwds = new Set<string>()
  for (const rec of records) {
    if (rec.archived) {
      archivedCwds.add(rec.cwd)
      continue
    }
    byCwd.set(rec.cwd, {
      id: rec.id,
      key: `${deviceId}:${rec.cwd}`,
      cwd: rec.cwd,
      name: rec.name || projectName(rec.cwd),
      pinned: rec.pinned,
      sort_key: rec.sort_key,
      archived: false,
      sessions: [],
      updated_at: rec.updated_at,
    })
  }
  for (const s of sessions) {
    const cwd = s.cwd || "~"
    let group = byCwd.get(cwd)
    if (!group) {
      // If a session lives in an archived project, only skip if no live sessions? Keep visible if user has sessions in it.
      if (archivedCwds.has(cwd) && s.state !== "running" && s.state !== "waiting") continue
      group = {
        key: `${deviceId}:${cwd}`,
        cwd,
        name: projectName(cwd),
        pinned: false,
        sort_key: "",
        archived: false,
        sessions: [],
        updated_at: s.updated_at,
      }
      byCwd.set(cwd, group)
    }
    group.sessions.push(s)
    group.updated_at = newer(group.updated_at, s.updated_at)
  }

  const list = [...byCwd.values()]
  for (const g of list) {
    g.sessions = sortDeviceSessions(g.sessions, sortMode, localPins)
  }
  return list.toSorted((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (sortMode === "manual") {
      if (a.sort_key && b.sort_key && a.sort_key !== b.sort_key) {
        return compareSortKey(a.sort_key, b.sort_key)
      }
      if (a.sort_key && !b.sort_key) return -1
      if (!a.sort_key && b.sort_key) return 1
    }
    return b.updated_at.localeCompare(a.updated_at) || a.name.localeCompare(b.name)
  })
}

/** Every project of one device (all agents together), newest first: the directory picker's suggestions. */
export function deviceProjects(
  sessions: SessionSummary[],
  extra: string[] = [],
  records: readonly ProjectRecordView[] = []
): { cwd: string; name: string }[] {
  const seen = new Map<string, string>()
  for (const rec of records) {
    if (!rec.archived && rec.cwd && !seen.has(rec.cwd)) seen.set(rec.cwd, rec.name || projectName(rec.cwd))
  }
  for (const s of sessions.toSorted((a, b) => b.updated_at.localeCompare(a.updated_at))) {
    if (s.cwd && !seen.has(s.cwd)) seen.set(s.cwd, projectName(s.cwd))
  }
  for (const cwd of extra) if (cwd && !seen.has(cwd)) seen.set(cwd, projectName(cwd))
  return [...seen.entries()].map(([cwd, name]) => ({ cwd, name }))
}

export const sessionKey = (s: Pick<SessionSummary, "device_id" | "id">) => `${s.device_id}:${s.id}`

export const sessionHref = (deviceId: string, sessionId: string) =>
  `/sessions/${encodeURIComponent(deviceId)}/${encodeURIComponent(sessionId)}`

export const deviceHref = (deviceId: string, tab?: string) =>
  `/devices/${encodeURIComponent(deviceId)}${tab ? `?tab=${tab}` : ""}`

/** Case-insensitive match of every whitespace-separated word of `query` somewhere in `haystack`. */
export function matchesQuery(query: string, ...haystack: (string | undefined | null)[]): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const text = haystack.filter(Boolean).join(" ").toLowerCase()
  return words.every((w) => text.includes(w))
}
