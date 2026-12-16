export type Phase = "running" | "waiting" | "completed" | "failed" | "cancelled" | "unknown"
export type Status = "waiting" | "running" | "error" | "unread" | "idle" | "offline"
export type Mode = "radar" | "matrix" | "board" | "list"
export type Member = { id: string; name: string; phase: Phase }
export type Source = {
  key: string
  deviceId: string
  sessionId: string
  device: string
  title: string
  project: string
  status: Status
  unread: boolean
  updated: number
}
export type Team = { members: Member[]; known: boolean }
export type Watch = { key: string; alias?: string; pinned?: boolean; readAt?: number; forceUnread?: boolean }
export type Item = Source & Team & Watch & { active: number }
export type Prefs = { watches: Watch[]; mode: Mode; mini: boolean; position?: { x: number; y: number }; swarm: boolean }

// Distinguish a parent wait from a first observation of an already waiting team
// without adding internal state to the public display or preferences payloads.
const nativeStatus = Symbol("native radar status")
type Projection = Item & { [nativeStatus]?: Status }

/** Session identifiers are scoped to a device and may contain separators. */
export function radarKey(deviceId: string, sessionId: string): string {
  return JSON.stringify([deviceId, sessionId])
}

function identity(key: unknown): [string, string] | undefined {
  if (typeof key !== "string") return
  try {
    const fields: unknown = JSON.parse(key)
    if (!Array.isArray(fields) || fields.length !== 2) return
    const [deviceId, sessionId] = fields
    if (typeof deviceId === "string" && deviceId.trim() && typeof sessionId === "string" && sessionId.trim()) return [deviceId, sessionId]
  } catch {
    // Ignore corrupt or unsupported persisted keys.
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function forcedUnread(watch: Watch, updated: number): boolean {
  return watch.forceUnread === true && (watch.readAt === undefined || updated <= watch.readAt)
}

/** Validate decoded local preferences; unknown fields are never propagated. */
export function parsePrefs(value: unknown): Prefs {
  const raw = record(value)
  const mode = raw?.mode
  const prefs: Prefs = {
    watches: [],
    mode: mode === "matrix" || mode === "board" || mode === "list" ? mode : "radar",
    mini: raw?.mini === true,
    swarm: raw?.swarm === true,
  }
  const position = record(raw?.position)
  if (finite(position?.x) && finite(position?.y)) prefs.position = { x: position.x, y: position.y }

  const seen = new Set<string>()
  for (const entry of Array.isArray(raw?.watches) ? raw.watches : []) {
    const rawWatch = record(entry)
    if (!rawWatch) continue
    const ids = identity(rawWatch.key)
    if (!ids) continue
    const key = radarKey(...ids)
    if (seen.has(key)) continue
    seen.add(key)
    const watch: Watch = { key }
    if (typeof rawWatch.alias === "string") {
      const alias = rawWatch.alias.trim().slice(0, 120).trimEnd()
      if (alias) watch.alias = alias
    }
    if (typeof rawWatch.pinned === "boolean") watch.pinned = rawWatch.pinned
    if (finite(rawWatch.readAt) && rawWatch.readAt >= 0) watch.readAt = rawWatch.readAt
    if (typeof rawWatch.forceUnread === "boolean") watch.forceUnread = rawWatch.forceUnread
    prefs.watches.push(watch)
  }
  return prefs
}

function isWorking(phase: Phase): boolean {
  return phase === "running" || phase === "waiting"
}

function isTerminal(phase: Phase | undefined): boolean {
  return phase === "completed" || phase === "failed" || phase === "cancelled"
}

function teamFor(team: Team | undefined): Team {
  if (!team?.known) return { members: [], known: false }
  const members = new Map<string, Member>()
  for (const { id, name, phase } of team.members) {
    if (!id) continue
    const previous = members.get(id)
    // A contradictory snapshot has no member-level version to break the tie.
    if (previous) {
      if (previous.phase !== phase) previous.phase = "unknown"
    } else {
      members.set(id, { id, name: name === id ? "" : name, phase })
    }
  }
  return { members: [...members.values()], known: true }
}

/** Keep only watched sessions, with pin/recent order shared by all views. */
export function projectRadar(sources: Source[], prefs: Prefs, teams: Record<string, Team>): Item[] {
  const latest = new Map<string, Source>()
  for (const source of sources) {
    const previous = latest.get(source.key)
    if (!previous || source.updated >= previous.updated) latest.set(source.key, source)
  }

  const items: Item[] = []
  const seen = new Set<string>()
  for (const watch of prefs.watches) {
    const { key } = watch
    if (seen.has(key)) continue
    seen.add(key)
    let source = latest.get(key)
    if (!source) {
      const ids = identity(key)
      if (!ids) continue
      const [deviceId, sessionId] = ids
      // IDs remain available for routing/unfollow, but are never display labels.
      source = { key, deviceId, sessionId, device: "", title: "", project: "", status: "offline", unread: false, updated: 0 }
    }

    const team = teamFor(prefs.swarm && source.status !== "offline" ? teams[key] : undefined)
    const active = team.members.filter((member) => member.phase === "running").length
    const waiting = team.members.some((member) => member.phase === "waiting")

    const unread = forcedUnread(watch, source.updated) || (
      source.status !== "offline" && (source.unread || source.status === "unread") &&
      (watch.readAt === undefined || source.updated > watch.readAt)
    )
    let status = source.status
    if (status !== "offline" && status !== "error" && status !== "waiting") {
      if (waiting) status = "waiting"
      else if (status === "running" || active > 0) status = "running"
      else status = unread ? "unread" : "idle"
    }

    const item: Projection = {
      ...source,
      ...watch,
      ...team,
      title: source.title === source.sessionId ? "" : source.title,
      device: source.device === source.deviceId ? "" : source.device,
      status,
      unread,
      active,
    }
    Object.defineProperty(item, nativeStatus, { value: source.status })
    items.push(item)
  }
  // Equal priorities keep the saved watch order (stable sort).
  return items.sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.updated - a.updated)
}

/** Compare successive observed projections; never alert for a baseline or a replay. */
export function transitions(previous: Item[], current: Item[]): Item[] {
  const before = new Map(previous.map((item) => [item.key, item]))
  return current.filter((item) => {
    const old = before.get(item.key)
    if (!old || old.status === "offline" || item.updated < old.updated) return false
    // A member may already put the card in the waiting column when the parent
    // starts waiting independently. The native edge must still alert once.
    const parent = (item as Projection)[nativeStatus]
    const oldParent = (old as Projection)[nativeStatus] ?? old.status
    if (parent === "waiting" && oldParent !== "waiting") return true
    if (item.status === old.status) return false
    if (item.status === "waiting") {
      return old.known || !item.members.some(({ phase }) => phase === "waiting")
    }
    if (item.status === "error") return true
    if (item.status !== "unread" || forcedUnread(item, item.updated)) return false

    // A live member's disappearance (or loss of the team feed) is not evidence
    // of settlement. Release a deferred parent result on confirmed terminal
    // phases; a fresh parent unread edge can also report its own result.
    if (!old.unread && item.updated > old.updated) return true
    const phases = new Map(item.members.map(({ id, phase }) => [id, phase]))
    return old.members.every(({ id, phase }) => !isWorking(phase) || (item.known && isTerminal(phases.get(id))))
  })
}
