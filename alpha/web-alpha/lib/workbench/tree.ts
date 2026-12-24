// The workbench hierarchy (spec §7): Device → Persistent Project (cwd) → Conversation (with Agent icon).
// Framework-free so the sidebar, ⌘K and the device page agree on one shape.

import type { DeviceRecord, ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import {
  buildDeviceCanonicalMap,
  canonicalOrderDeviceId,
  canonicalProjectOrderKey,
  canonicalSessionOrderKey,
  sortWithOrderState,
  type SidebarOrderPartition,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"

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
  omp: "Oh My Pi",
  "oh-my-pi": "Oh My Pi",
  ohmypi: "Oh My Pi",
  dsh: "DeepSeek Harness",
  opencode: "OpenCode",
  cursor: "Cursor",
  qwen: "Qwen Code",
  kimi: "Kimi Code",
  minimax: "MiniMax Code",
  mcode: "MiniMax Code",
  qoder: "Qoder",
  qodercli: "Qoder",
  codebuddy: "CodeBuddy",
  "codebuddy-code": "CodeBuddy",
  cbc: "CodeBuddy",
  workbuddy: "WorkBuddy",
  wb: "WorkBuddy",
}

/** How an agent id reads: the device's own runtime name when known, else a known label, else the id capitalised. */
export function agentLabel(agent: string, runtimes?: { id: string; name: string }[]): string {
  const fromDevice = runtimes?.find((r) => r.id === agent)?.name
  if (fromDevice) return fromDevice
  const known = KNOWN_AGENTS[agent.toLowerCase()]
  if (known) return known
  return agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : agent
}

/** True when `cwd` represents the user's home directory (`~`, `/Users/<name>`, `/home/<name>`, `C:\Users\<name>`). */
export function isHomeDirectory(cwd: string | null | undefined): boolean {
  if (!cwd) return false
  const trimmed = cwd.trim().replace(/[\\/]+$/, "")
  if (!trimmed) return false
  if (trimmed === "~") return true
  return (
    /^(\/Users|\/home)\/[^/]+$/.test(trimmed) ||
    /^[A-Za-z]:[\\/]Users[\\/][^\\/]+$/i.test(trimmed)
  )
}

/** The project name for a working directory: its last path segment ("~" for a home directory). */
export function projectName(cwd: string): string {
  const trimmed = cwd.trim().replace(/[\\/]+$/, "")
  if (!trimmed || isHomeDirectory(trimmed)) return "~"
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/**
 * Display label for a project directory: respects custom project names, maps home directory (`~`)
 * to `homeLabel` when provided (e.g. `t("newConv.homeDirectory")`), otherwise falls back to `projectName(cwd)`.
 */
export function formatProjectDisplayName(
  cwd: string,
  customName?: string | null,
  homeLabel?: string
): string {
  const name = customName?.trim()
  if (name && !(isHomeDirectory(cwd) && name === "~")) return name
  if (isHomeDirectory(cwd)) return homeLabel ?? "~"
  return projectName(cwd)
}

/** A path with the home directory written as `~`. */
export function tildePath(path: string): string {
  return path.replace(/^(\/Users|\/home)\/[^/]+/, "~").replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+/i, "~")
}

/** Offline fallback temporary conversation subdirectories matching Connector's `AGENT_CATALOG`. */
export const DEFAULT_AGENT_SCRATCH_DIRS: Readonly<Record<string, readonly string[]>> = {
  claude: ["~/Documents/Claude", "~/.claude"],
  "claude-code": ["~/Documents/Claude", "~/.claude"],
  codex: ["~/Documents/Codex", "~/.codex"],
  antigravity: ["~/Documents/antigravity", "~/.gemini/antigravity"],
  pi: ["~/.pi"],
  omp: ["~/.omp"],
  amp: ["~/.amp"],
  auggie: ["~/.augment"],
  copilot: ["~/.copilot"],
  cursor: ["~/.cursor"],
  opencode: ["~/.opencode"],
  qwen: ["~/.qwen"],
  kimi: ["~/.kimi-code"],
  minimax: ["~/.minimax"],
  goose: ["~/.config/goose"],
  kilo: ["~/.kilocode"],
  qoder: ["~/.qoder"],
  codebuddy: ["~/.codebuddy"],
  workbuddy: ["~/WorkBuddy", "~/.workbuddy", "~/.agents-anywhere/workbuddy-placeholder"],
}

export interface TemporarySessionContext {
  deviceScratchRoots?: Record<string, string | undefined>
  deviceAgentScratchDirs?: Record<string, Record<string, readonly string[] | undefined> | undefined>
}

/** True when `path` is a Windows drive path (e.g. `C:\`, `D:\code`, `d:/work`). */
export function isWindowsPath(path: string | null | undefined): boolean {
  return Boolean(path && /^[A-Za-z]:(?:[\\/]|$)/.test(path.trim()))
}

/** True when `path` is a Windows UNC share path (`\\server\share\...` or `//server/share/...`). */
export function isUncPath(path: string | null | undefined): boolean {
  return Boolean(path && /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(path.trim()))
}

/**
 * Strip a single RFC 8089 URI leading slash/backslash before a Windows drive letter
 * (`/D:/foo` -> `D:/foo`, `\d:\foo` -> `d:\foo`), leaving POSIX paths and UNC shares untouched.
 */
export function stripWindowsUriLeadingSlash(path: string): string {
  const match = /^[\\/]([A-Za-z]:(?:[\\/]|$).*)$/.exec(path)
  return match ? match[1]! : path
}

/** True when `path` is absolute on either POSIX (`/…`, `~…`) or Windows (`D:\…`, `D:/…`, `\\server\share\…`). */
export function isAbsoluteDevicePath(path: string | null | undefined): boolean {
  if (!path) return false
  const trimmed = path.trim()
  if (!trimmed) return false
  return (
    trimmed.startsWith("/") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    isWindowsPath(trimmed) ||
    isUncPath(trimmed)
  )
}

/**
 * Resolve a device file path against an optional conversation `cwd` across POSIX and Windows:
 * - repairs URI-prefixed Windows drive paths (`/D:/…` -> `D:/…`)
 * - preserves absolute POSIX, home (`~`), Windows drive, and UNC paths without prefixing `cwd`
 * - joins relative paths using `cwd`'s native separator (`\` vs `/`).
 */
export function resolveDevicePath(rawPath: string, cwd?: string | null): string {
  const trimmed = stripWindowsUriLeadingSlash(rawPath.trim())
  if (!trimmed) return ""
  if (isAbsoluteDevicePath(trimmed)) return trimmed
  const base = cwd ? stripWindowsUriLeadingSlash(cwd.trim()) : ""
  if (!base) return trimmed
  const rel = trimmed.replace(/^\.[\\/]/, "")
  const useBackslash = (isWindowsPath(base) || isUncPath(base)) && !base.includes("/")
  const sep = useBackslash ? "\\" : "/"
  const cleanRel = useBackslash ? rel.replace(/\//g, "\\") : rel
  if (base.endsWith("/") || base.endsWith("\\")) {
    return `${base}${cleanRel}`
  }
  return `${base}${sep}${cleanRel}`
}

/** File or folder basename across both `/` and `\` separators. */
export function devicePathBaseName(path: string): string {
  const normalized = stripWindowsUriLeadingSlash(path.trim())
  if (!normalized) return ""
  if (normalized === "/" || /^[A-Za-z]:[\\/]?$/.test(normalized)) return normalized
  const stripped = normalized.replace(/[\\/]+$/, "")
  const idx = Math.max(stripped.lastIndexOf("/"), stripped.lastIndexOf("\\"))
  return idx >= 0 ? stripped.slice(idx + 1) || stripped : stripped
}

/** Parent directory portion across both `/` and `\` separators (empty string when no separator exists). */
export function devicePathDirName(path: string): string {
  const normalized = stripWindowsUriLeadingSlash(path.trim())
  if (!normalized) return ""
  const stripped = normalized.length > 1 ? normalized.replace(/[\\/]+$/, "") : normalized
  const idx = Math.max(stripped.lastIndexOf("/"), stripped.lastIndexOf("\\"))
  if (idx < 0) return ""
  if (idx === 0) return stripped[0]!
  const head = stripped.slice(0, idx)
  if (/^[A-Za-z]:$/.test(head)) return `${head}${stripped[idx]!}`
  return head
}

/** Canonical comparison key for deduplicating file tabs & recent files across `/`, `\`, `/D:/…`, and drive case. */
export function canonicalFileTabPathKey(path: string): string {
  const repaired = stripWindowsUriLeadingSlash(path.trim())
  if (!repaired) return ""
  if (isUncPath(repaired)) {
    const rest = repaired.slice(2).replace(/[\\/]+/g, "/").replace(/\/+$/, "")
    return `//${rest}`.toLowerCase()
  }
  const slash = repaired.replace(/[\\/]+/g, "/")
  const trimmed =
    slash.length > 1 && !/^[A-Za-z]:\/$/.test(slash) ? slash.replace(/\/+$/, "") : slash
  return /^[A-Za-z]:(?:\/|$)/.test(trimmed) ? trimmed.toLowerCase() : trimmed
}

/** True when a directory entry represents a Windows drive root (`C:\`, `D:\`). */
export function isWindowsDriveEntry(entry: { path: string; is_dir: boolean }): boolean {
  return entry.is_dir && /^[A-Za-z]:[\\/]?$/.test(entry.path.trim())
}

/** True when a `ListDirsResult` is the Windows virtual drives root (`/` -> `C:\`, `D:\`, ...). */
export function isWindowsDrivesRoot(
  listing:
    | { path: string; parent: string | null; entries: readonly { path: string; is_dir: boolean }[] }
    | null
    | undefined
): boolean {
  return Boolean(
    listing &&
      listing.path === "/" &&
      listing.parent === null &&
      listing.entries.length > 0 &&
      listing.entries.every(isWindowsDriveEntry)
  )
}

function normalizeSlashPath(raw: string): string {
  const replaced = raw.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "")
  const macNormalized = replaced.replace(/^\/private\/(tmp|var)(?=\/|$)/, "/$1")
  return /^[A-Za-z]:(?:\/|$)/.test(macNormalized) ? macNormalized.toLowerCase() : macNormalized
}

function normalizeTildeSlashPath(raw: string): string {
  const slash = normalizeSlashPath(raw)
  return slash
    .replace(/^(\/Users|\/home)\/[^/]+(?=\/|$)/, "~")
    .replace(/^[a-z]:\/users\/[^/]+(?=\/|$)/i, "~")
}

/** Boundary-safe containment check: true if `target` equals `parent` or sits inside it. Never treats `/` or `~` as recursive. */
export function isPathWithin(target: string, parent: string): boolean {
  const rawTarget = normalizeSlashPath(target)
  const rawParent = normalizeSlashPath(parent)
  if (!rawTarget || !rawParent || rawParent === "/") return false

  const tildeParent = normalizeTildeSlashPath(rawParent)
  if (tildeParent === "~") return false

  if (rawParent.startsWith("~/")) {
    const tildeTarget = normalizeTildeSlashPath(rawTarget)
    return tildeTarget === tildeParent || tildeTarget.startsWith(`${tildeParent}/`)
  }
  if (rawTarget === rawParent || rawTarget.startsWith(`${rawParent}/`)) {
    return true
  }
  // Fallback tilde match when one side came from a different user path spelling (e.g. offline cache)
  const tildeTarget = normalizeTildeSlashPath(rawTarget)
  if (tildeTarget.startsWith("~/") && tildeParent.startsWith("~/")) {
    return tildeTarget === tildeParent || tildeTarget.startsWith(`${tildeParent}/`)
  }
  return false
}

/**
 * A throwaway checkout, as the Connector defines one: the OS temp directory, or an agent worktree such as
 * `<repo>/.claude/worktrees/<name>`. Sessions that ran there are temporary conversations, never projects.
 */
export function isThrowawayPath(cwd: string): boolean {
  const slash = normalizeSlashPath(cwd.trim())
  if (!slash || slash === "/") return true
  // os.tmpdir() on each platform: macOS hands out /private/var/folders/…/T and symlinks /tmp there, Linux uses
  // /tmp and /var/tmp, Windows %TEMP% under AppData\Local\Temp. A path inside one of them is never a project.
  return (
    /^(?:\/private)?\/tmp(?:\/|$)/.test(slash) ||
    /^(?:\/private)?\/var\/tmp(?:\/|$)/.test(slash) ||
    /^(?:\/private)?\/var\/folders(?:\/|$)/.test(slash) ||
    /\/appdata\/local\/temp(?:\/|$)/i.test(slash)
  )
}

const WORKTREE_PATH_RE = /^(.*)\/\.[a-z0-9-]+\/worktrees\/[^/]+(?:\/.*)?$/i

/**
 * The directory a conversation is grouped under: a worktree (`<repo>/.claude/worktrees/<name>`, or another agent's
 * dot dir) is a checkout of its repository, so its sessions belong to `<repo>` — not to a project of their own, and
 * not to temporary conversations.
 */
export function projectCwdOf(cwd: string): string {
  const trimmed = cwd.trim()
  if (!trimmed) return ""
  const windowsDrive = /^([a-z]):(?:[\\/]|$)/i.exec(trimmed)
  const slashPreservingCase = trimmed
    .replace(/[\\/]+/g, "/")
    .replace(/\/+$/, "")
    .replace(/^\/private\/(tmp|var)(?=\/|$)/, "/$1")
  const match = WORKTREE_PATH_RE.exec(slashPreservingCase)
  if (windowsDrive) {
    const parent = match?.[1] || slashPreservingCase
    return windowsDrive[1].toUpperCase() + ":" + (parent.slice(2).replace(/\//g, "\\") || "\\")
  }
  if (match?.[1]) {
    return match[1]
  }
  if (trimmed === "/") return trimmed
  return trimmed.replace(/[\\/]+$/, "")
}

/** True when `cwd` sits inside an agent git worktree such as `<repo>/.claude/worktrees/<name>`. */
export function isWorktreePath(cwd: string): boolean {
  const trimmed = cwd.trim()
  if (!trimmed) return false
  return Boolean(WORKTREE_PATH_RE.exec(normalizeSlashPath(trimmed))?.[1])
}

function isScratchPathForDevice(
  deviceId: string,
  cwd: string,
  agent: string | undefined,
  tempContext?: TemporarySessionContext
): boolean {
  const trimmed = cwd.trim()
  if (!trimmed) return true
  const deviceRoot = tempContext?.deviceScratchRoots?.[deviceId]
  if (deviceRoot && isPathWithin(trimmed, deviceRoot)) return true
  if (isPathWithin(trimmed, "~/.agents-anywhere/workspaces")) return true
  const slash = normalizeSlashPath(trimmed)
  if (/\/connector-v3\/workspaces(?:\/|$)/.test(slash)) return true

  const deviceAgents = tempContext?.deviceAgentScratchDirs?.[deviceId]
  const hasDeviceAgents = Boolean(deviceAgents && Object.keys(deviceAgents).length > 0)
  if (agent) {
    const live = hasDeviceAgents ? deviceAgents?.[agent] : undefined
    const dirs = live !== undefined ? live : (DEFAULT_AGENT_SCRATCH_DIRS[agent.toLowerCase()] ?? [])
    return dirs.some((d) => isPathWithin(trimmed, d))
  }
  if (hasDeviceAgents && deviceAgents) {
    for (const dirs of Object.values(deviceAgents)) {
      if (dirs?.some((d) => isPathWithin(trimmed, d))) return true
    }
    return false
  }
  for (const dirs of Object.values(DEFAULT_AGENT_SCRATCH_DIRS)) {
    if (dirs.some((d) => isPathWithin(trimmed, d))) return true
  }
  return false
}

/**
 * Given any raw working directory (`cwd`), applies the unified project-path rules to produce either:
 * - the single canonical project path it belongs to (e.g. rewriting agent worktrees `<repo>/.claude/worktrees/<name>`
 *   to `<repo>` and stripping trailing slashes), or
 * - `null` when it does not belong to any project (empty, OS temp / throwaway path, AA scratch workspace, or agent
 *   scratch directory — unless explicitly added or pinned in `explicitManualCwds`).
 *
 * Every view that classifies, groups, or counts projects (sidebar, device overview, device conversations,
 * new-conversation picker, command palette) derives project membership exclusively from this resolved path.
 */
export function resolveProjectCwd(
  rawCwd: string | undefined | null,
  options: {
    deviceId: string
    agent?: string
    tempContext?: TemporarySessionContext
    explicitManualCwds?: ReadonlySet<string>
  }
): string | null {
  const trimmed = rawCwd?.trim() ?? ""
  if (!trimmed) return null
  const project = projectCwdOf(trimmed)
  if (!project) return null
  if (options.explicitManualCwds?.has(trimmed) || options.explicitManualCwds?.has(project)) {
    return project
  }
  if (isThrowawayPath(trimmed) || isThrowawayPath(project)) return null
  if (
    isScratchPathForDevice(options.deviceId, trimmed, options.agent, options.tempContext) ||
    isScratchPathForDevice(options.deviceId, project, options.agent, options.tempContext)
  ) {
    return null
  }
  return project
}

/**
 * Whether a conversation is a temporary (scratch) conversation that belongs under Recent instead of Projects:
 * simply `resolveProjectCwd(...) === null`.
 */
export function isTemporarySession(
  session: Pick<SessionSummary, "device_id" | "agent" | "cwd">,
  tempContext?: TemporarySessionContext,
  explicitManualCwds?: ReadonlySet<string>
): boolean {
  return (
    resolveProjectCwd(session.cwd, {
      deviceId: session.device_id,
      agent: session.agent,
      tempContext,
      explicitManualCwds,
    }) === null
  )
}

export function explicitProjectCwdSet(records: readonly ProjectRecordView[] | undefined): Set<string> {
  const out = new Set<string>()
  if (!records) return out
  for (const rec of records) {
    if (rec.archived || !rec.cwd) continue
    if (rec.pinned || rec.manual !== false) {
      const trimmed = rec.cwd.trim()
      if (trimmed) {
        out.add(trimmed)
        const canonical = projectCwdOf(trimmed)
        if (canonical) out.add(canonical)
      }
    }
  }
  return out
}

function allManualProjectCwdSet(records: readonly ProjectRecordView[] | undefined): Set<string> {
  const out = new Set<string>()
  if (!records) return out
  for (const rec of records) {
    if (!rec.cwd) continue
    if (rec.pinned || rec.manual !== false) {
      const trimmed = rec.cwd.trim()
      if (trimmed) {
        out.add(trimmed)
        const canonical = projectCwdOf(trimmed)
        if (canonical) out.add(canonical)
      }
    }
  }
  return out
}

/** True when a conversation itself is hidden by the user (`archived`) or suppressed internally (`hidden`). */
export function isSessionHiddenByMeta(s: Pick<SessionSummary, "archived" | "hidden">): boolean {
  return Boolean(s.hidden || s.archived)
}

interface CanonicalProjectRecord {
  id: string
  cwd: string
  name: string
  pinned: boolean
  manuallyCreated: boolean
  sort_key: string
  updated_at: string
  fallbackUpdatedAt: string
  exactMatch: boolean
}

function collectCanonicalProjectRecords(
  deviceId: string,
  records: readonly ProjectRecordView[],
  tempContext?: TemporarySessionContext
): {
  byCwd: Map<string, CanonicalProjectRecord>
  archivedCwds: Set<string>
  explicitManualCwds: Set<string>
  allManualCwds: Set<string>
  archivedRecordsByCwd: Map<string, ProjectRecordView>
} {
  const explicitManualCwds = explicitProjectCwdSet(records)
  const allManualCwds = allManualProjectCwdSet(records)
  const archivedCwds = new Set<string>()
  const archivedRecordsByCwd = new Map<string, ProjectRecordView>()
  const byCwd = new Map<string, CanonicalProjectRecord>()

  for (const rec of records) {
    if (!rec.cwd) continue
    const worktree = isWorktreePath(rec.cwd)
    if (rec.archived) {
      const archivedCwd = resolveProjectCwd(rec.cwd, {
        deviceId,
        tempContext,
        explicitManualCwds: allManualCwds,
      })
      if (!worktree && archivedCwd) {
        archivedCwds.add(archivedCwd)
        if (!archivedRecordsByCwd.has(archivedCwd)) {
          archivedRecordsByCwd.set(archivedCwd, rec)
        }
      }
      continue
    }
    const cwd = resolveProjectCwd(rec.cwd, { deviceId, tempContext, explicitManualCwds })
    if (!cwd) continue
    if (!rec.pinned && rec.manual === false && worktree) continue

    const exactMatch = normalizeSlashPath(rec.cwd) === normalizeSlashPath(cwd)
    const candidate: CanonicalProjectRecord = {
      id: rec.id,
      cwd,
      name: exactMatch ? rec.name || projectName(cwd) : projectName(cwd),
      pinned: rec.pinned,
      manuallyCreated: rec.manual !== false,
      sort_key: rec.sort_key,
      updated_at: rec.manual === false ? "" : rec.updated_at,
      fallbackUpdatedAt: rec.updated_at,
      exactMatch,
    }

    const prev = byCwd.get(cwd)
    if (!prev) {
      byCwd.set(cwd, candidate)
      continue
    }
    const candidateWins =
      (candidate.exactMatch && !prev.exactMatch) ||
      (candidate.exactMatch === prev.exactMatch && candidate.pinned && !prev.pinned) ||
      (candidate.exactMatch === prev.exactMatch &&
        candidate.pinned === prev.pinned &&
        candidate.manuallyCreated &&
        !prev.manuallyCreated) ||
      (candidate.exactMatch === prev.exactMatch &&
        candidate.pinned === prev.pinned &&
        candidate.manuallyCreated === prev.manuallyCreated &&
        candidate.fallbackUpdatedAt > prev.fallbackUpdatedAt)
    if (candidateWins) {
      byCwd.set(cwd, {
        ...candidate,
        pinned: candidate.pinned || prev.pinned,
        manuallyCreated: candidate.manuallyCreated || prev.manuallyCreated,
      })
    } else {
      byCwd.set(cwd, {
        ...prev,
        pinned: prev.pinned || candidate.pinned,
        manuallyCreated: prev.manuallyCreated || candidate.manuallyCreated,
      })
    }
  }

  for (const cwd of archivedCwds) {
    byCwd.delete(cwd)
  }

  return { byCwd, archivedCwds, explicitManualCwds, allManualCwds, archivedRecordsByCwd }
}

/**
 * Filter out conversations that should not appear in normal lists:
 * - internally suppressed (`s.hidden`) or explicitly hidden (`s.archived`)
 * - non-pinned conversations under a hidden project
 *
 * Pinned conversations whose parent project is hidden intentionally STAY visible.
 */
export function filterVisibleSessions(
  sessions: readonly SessionSummary[],
  deviceProjectsMap: Record<string, readonly ProjectRecordView[] | undefined>,
  opts?: {
    tempContext?: TemporarySessionContext
    localPins?: ReadonlySet<string>
  }
): SessionSummary[] {
  const localPins = opts?.localPins
  const cache = new Map<
    string,
    { archivedCwds: Set<string>; allManualCwds: Set<string> }
  >()
  const getDeviceHidden = (deviceId: string) => {
    let entry = cache.get(deviceId)
    if (!entry) {
      const collected = collectCanonicalProjectRecords(
        deviceId,
        deviceProjectsMap[deviceId] ?? [],
        opts?.tempContext
      )
      entry = { archivedCwds: collected.archivedCwds, allManualCwds: collected.allManualCwds }
      cache.set(deviceId, entry)
    }
    return entry
  }

  return sessions.filter((s) => {
    if (isSessionHiddenByMeta(s)) return false
    if (s.pinned || localPins?.has(sessionKey(s))) return true
    const { archivedCwds, allManualCwds } = getDeviceHidden(s.device_id)
    if (archivedCwds.size === 0) return true
    const cwd = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id,
      agent: s.agent,
      tempContext: opts?.tempContext,
      explicitManualCwds: allManualCwds,
    })
    return !(cwd && archivedCwds.has(cwd))
  })
}

/** Find the hidden parent project record for a session, if its canonical project is currently hidden. */
export function findHiddenParentProject(
  deviceId: string,
  session: Pick<SessionSummary, "device_id" | "agent" | "cwd">,
  records: readonly ProjectRecordView[] = [],
  tempContext?: TemporarySessionContext
): ProjectRecordView | null {
  const { archivedRecordsByCwd, allManualCwds } = collectCanonicalProjectRecords(deviceId, records, tempContext)
  if (archivedRecordsByCwd.size === 0) return null
  const cwd = resolveProjectCwd(session.cwd, {
    deviceId: session.device_id || deviceId,
    agent: session.agent,
    tempContext,
    explicitManualCwds: allManualCwds,
  })
  return (cwd ? archivedRecordsByCwd.get(cwd) : undefined) ?? null
}

export interface HiddenProjectEntry {
  record: ProjectRecordView
  canonicalCwd: string
  /** Number of non-pinned, non-individually-hidden conversations currently hidden along with this project. */
  hiddenSessionCount: number
}

export interface HiddenSessionEntry {
  session: SessionSummary
  projectCwd: string | null
  parentProjectId: string | null
  parentProjectName: string | null
}

/** Collect hidden projects and individually hidden conversations for one device's restore view. */
export function collectHiddenItemsForDevice(
  deviceId: string,
  sessions: readonly SessionSummary[],
  records: readonly ProjectRecordView[] = [],
  opts?: {
    tempContext?: TemporarySessionContext
    localPins?: ReadonlySet<string>
  }
): {
  hiddenProjects: HiddenProjectEntry[]
  hiddenSessions: HiddenSessionEntry[]
} {
  const localPins = opts?.localPins
  const { archivedRecordsByCwd, allManualCwds } = collectCanonicalProjectRecords(
    deviceId,
    records,
    opts?.tempContext
  )

  const deviceSessions = sessions.filter((s) => s.device_id === deviceId)
  const countsByCwd = new Map<string, number>()
  const hiddenSessions: HiddenSessionEntry[] = []

  for (const s of deviceSessions) {
    if (s.hidden) continue
    const projectCwd = resolveProjectCwd(s.cwd, {
      deviceId,
      agent: s.agent,
      tempContext: opts?.tempContext,
      explicitManualCwds: allManualCwds,
    })
    if (s.archived) {
      const parent = projectCwd ? archivedRecordsByCwd.get(projectCwd) : undefined
      hiddenSessions.push({
        session: s,
        projectCwd,
        parentProjectId: parent?.id ?? null,
        parentProjectName: parent?.name ?? null,
      })
      continue
    }
    const pinned = s.pinned || Boolean(localPins?.has(sessionKey(s)))
    if (!pinned && projectCwd && archivedRecordsByCwd.has(projectCwd)) {
      countsByCwd.set(projectCwd, (countsByCwd.get(projectCwd) ?? 0) + 1)
    }
  }

  hiddenSessions.sort(
    (a, b) => b.session.updated_at.localeCompare(a.session.updated_at) || a.session.id.localeCompare(b.session.id)
  )

  const hiddenProjects: HiddenProjectEntry[] = records
    .filter((rec) => rec.archived)
    .map((rec) => {
      const canonicalCwd =
        resolveProjectCwd(rec.cwd, {
          deviceId,
          tempContext: opts?.tempContext,
          explicitManualCwds: allManualCwds,
        }) ?? projectCwdOf(rec.cwd)
      return {
        record: rec,
        canonicalCwd,
        hiddenSessionCount: countsByCwd.get(canonicalCwd) ?? 0,
      }
    })
    .toSorted(
      (a, b) =>
        b.record.updated_at.localeCompare(a.record.updated_at) || a.record.name.localeCompare(b.record.name)
    )

  return { hiddenProjects, hiddenSessions }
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
    const cwd = projectCwdOf(s.cwd)
    const key = `${s.device_id}:${cwd}`
    let project = projects.get(key)
    if (!project) {
      project = { key, cwd, name: projectName(cwd), sessions: [], updated_at: s.updated_at }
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

/** Sort sessions inside a project or device: pinned first (by `sort_key` ASC), then manual `sort_key` or `updated_at` desc. */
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
    // Pinned items honor their manual sort_key in both modes (aligned with Connector SQL).
    // Records with a valid sort_key always come before legacy/unranked records lacking sort_key so
    // older Connector entries never hijack the top above newly created ranked items (and preserve strict transitivity).
    if (pa || sortMode === "manual") {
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
  localPins?: ReadonlySet<string>,
  tempContext?: TemporarySessionContext
): DeviceProjectGroup[] {
  const { byCwd: recordMap, archivedCwds, explicitManualCwds, allManualCwds } = collectCanonicalProjectRecords(
    deviceId,
    records,
    tempContext
  )
  const byCwd = new Map<string, DeviceProjectGroup & { manuallyCreated: boolean; fallbackUpdatedAt: string }>()
  for (const [cwd, rec] of recordMap) {
    byCwd.set(cwd, {
      id: rec.id,
      key: `${deviceId}:${cwd}`,
      cwd,
      name: rec.name,
      pinned: rec.pinned,
      sort_key: rec.sort_key,
      archived: false,
      sessions: [],
      updated_at: rec.updated_at,
      manuallyCreated: rec.manuallyCreated,
      fallbackUpdatedAt: rec.fallbackUpdatedAt,
    })
  }

  for (const s of sessions) {
    if (isSessionHiddenByMeta(s)) continue
    const hiddenCheckCwd = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id || deviceId,
      agent: s.agent,
      tempContext,
      explicitManualCwds: allManualCwds,
    })
    if (hiddenCheckCwd && archivedCwds.has(hiddenCheckCwd)) continue
    const cwd = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id || deviceId,
      agent: s.agent,
      tempContext,
      explicitManualCwds,
    })
    if (!cwd) continue
    let group = byCwd.get(cwd)
    if (!group) {
      if (archivedCwds.has(cwd)) continue
      group = {
        key: `${deviceId}:${cwd}`,
        cwd,
        name: projectName(cwd),
        pinned: false,
        sort_key: "",
        archived: false,
        sessions: [],
        updated_at: s.updated_at,
        manuallyCreated: false,
        fallbackUpdatedAt: "",
      }
      byCwd.set(cwd, group)
    }
    group.sessions.push(s)
    group.updated_at = newer(group.updated_at, s.updated_at)
  }

  const list: DeviceProjectGroup[] = []
  for (const g of byCwd.values()) {
    if (!g.manuallyCreated && !g.pinned && g.sessions.length === 0) continue
    list.push({
      ...(g.id ? { id: g.id } : {}),
      key: g.key,
      cwd: g.cwd,
      name: g.name,
      pinned: g.pinned,
      sort_key: g.sort_key,
      archived: g.archived,
      sessions: sortDeviceSessions(g.sessions, sortMode, localPins),
      updated_at: g.updated_at || g.fallbackUpdatedAt,
    })
  }
  return list.toSorted((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.pinned || sortMode === "manual") {
      if (a.sort_key && b.sort_key && a.sort_key !== b.sort_key) {
        return compareSortKey(a.sort_key, b.sort_key)
      }
      if (a.sort_key && !b.sort_key) return -1
      if (!a.sort_key && b.sort_key) return 1
    }
    return b.updated_at.localeCompare(a.updated_at) || a.name.localeCompare(b.name)
  })
}

interface ProjectOrderLike {
  pinned: boolean
  sort_key: string
  hasRunning?: boolean
  emptyManual?: boolean
  updated_at: string
  name: string
  tieKey: string
}

function compareProjectOrder(a: ProjectOrderLike, b: ProjectOrderLike, sortMode: SortMode): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  if (a.pinned || sortMode === "manual") {
    if (a.sort_key && b.sort_key && a.sort_key !== b.sort_key) {
      return compareSortKey(a.sort_key, b.sort_key)
    }
    if (a.sort_key && !b.sort_key) return -1
    if (!a.sort_key && b.sort_key) return 1
  }
  if (Boolean(a.hasRunning) !== Boolean(b.hasRunning)) return a.hasRunning ? -1 : 1
  if (a.hasRunning) {
    return b.updated_at.localeCompare(a.updated_at) || compareSortKey(a.tieKey, b.tieKey)
  }
  if (Boolean(a.emptyManual) !== Boolean(b.emptyManual)) return a.emptyManual ? -1 : 1
  return (
    b.updated_at.localeCompare(a.updated_at) ||
    a.name.localeCompare(b.name) ||
    compareSortKey(a.tieKey, b.tieKey)
  )
}

/**
 * Every visible project of one device, aligned 1:1 with `WorkbenchSidebar` (`buildFilteredProjectGroups`):
 * pinned projects first, then ordered by device `sortMode` (`manual` sort_key or merged latest session `updated_at` desc),
 * excluding archived projects and empty auto-generated (`manual: false`) records.
 */
export function deviceProjects(
  sessions: SessionSummary[],
  extra: string[] = [],
  records: readonly ProjectRecordView[] = [],
  tempContext?: TemporarySessionContext,
  options?: { deviceId?: string; sortMode?: SortMode }
): { cwd: string; name: string; pinned?: boolean }[] {
  const deviceId = options?.deviceId ?? sessions[0]?.device_id ?? ""
  const sortMode = options?.sortMode ?? "recent"
  const { byCwd: recordMap, archivedCwds, explicitManualCwds, allManualCwds } = collectCanonicalProjectRecords(
    deviceId,
    records,
    tempContext
  )

  type Entry = {
    cwd: string
    name: string
    pinned: boolean
    manuallyCreated: boolean
    sort_key: string
    updated_at: string
    hasSession: boolean
    hasRunning: boolean
  }

  const byCwd = new Map<string, Entry>()
  for (const [cwd, rec] of recordMap) {
    byCwd.set(cwd, {
      cwd,
      name: rec.name,
      pinned: rec.pinned,
      manuallyCreated: rec.manuallyCreated,
      sort_key: rec.sort_key,
      updated_at: rec.updated_at,
      hasSession: false,
      hasRunning: false,
    })
  }

  for (const s of sessions) {
    if (isSessionHiddenByMeta(s)) continue
    const hiddenCheckCwd = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id || deviceId,
      agent: s.agent,
      tempContext,
      explicitManualCwds: allManualCwds,
    })
    if (hiddenCheckCwd && archivedCwds.has(hiddenCheckCwd)) continue
    const cwd = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id || deviceId,
      agent: s.agent,
      tempContext,
      explicitManualCwds,
    })
    if (!cwd) continue
    const active = sessionIsActiveWork(s)
    let entry = byCwd.get(cwd)
    if (!entry) {
      if (archivedCwds.has(cwd)) continue
      entry = {
        cwd,
        name: projectName(cwd),
        pinned: false,
        manuallyCreated: false,
        sort_key: "",
        updated_at: s.updated_at,
        hasSession: true,
        hasRunning: active,
      }
      byCwd.set(cwd, entry)
    } else {
      entry.hasSession = true
      if (active) entry.hasRunning = true
      entry.updated_at = newer(entry.updated_at, s.updated_at)
    }
  }

  const visible = [...byCwd.values()]
    .filter((entry) => entry.manuallyCreated || entry.pinned || entry.hasSession)
    .toSorted((a, b) =>
      compareProjectOrder(
        {
          pinned: a.pinned,
          sort_key: a.sort_key,
          hasRunning: a.hasRunning,
          emptyManual: a.manuallyCreated && !a.hasSession,
          updated_at: a.updated_at,
          name: a.name,
          tieKey: a.cwd,
        },
        {
          pinned: b.pinned,
          sort_key: b.sort_key,
          hasRunning: b.hasRunning,
          emptyManual: b.manuallyCreated && !b.hasSession,
          updated_at: b.updated_at,
          name: b.name,
          tieKey: b.cwd,
        },
        sortMode
      )
    )

  const seen = new Set(visible.map((entry) => entry.cwd))
  const out: { cwd: string; name: string; pinned?: boolean }[] = visible.map((entry) => ({
    cwd: entry.cwd,
    name: entry.name,
    pinned: entry.pinned || undefined,
  }))
  for (const raw of extra) {
    const cwd = resolveProjectCwd(raw, { deviceId, tempContext, explicitManualCwds })
    if (cwd && !seen.has(cwd)) {
      seen.add(cwd)
      out.push({ cwd, name: projectName(cwd) })
    }
  }
  return out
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

// ── Cross-Device AA v2-Style Sidebar Model ─────────────────────────────────────────────────────────

export interface SidebarFilter {
  deviceId: string
  agent: string
}

export const DEFAULT_SIDEBAR_FILTER: SidebarFilter = {
  deviceId: "all",
  agent: "all",
}

export interface ProjectAgentSummary {
  agent: string
  label: string
  count: number
}

export interface CrossDeviceProjectGroup {
  deviceId: string
  deviceName: string
  deviceOnline: boolean
  /** Persistent project record id when registered on Connector (`aa.v3.Device/list_projects`). */
  id?: string
  /** `${deviceId}:${cwd}` */
  key: string
  cwd: string
  name: string
  pinned: boolean
  manuallyCreated: boolean
  sort_key: string
  /** Non-pinned sessions in this project matching the active filter (pinned sessions live in Pinned). */
  sessions: SessionSummary[]
  /** Agent counts across all sessions in this project matching the active filter. */
  agents: ProjectAgentSummary[]
  hasRunning: boolean
  updated_at: string
}

/**
 * Deterministic ordering for working devices:
 * - Devices explicitly placed in `manualOrder` appear first in that exact sequence.
 * - All remaining devices (and all devices by default) are sorted lexicographically by display name
 *   (case-insensitive, natural numeric order), tie-broken by exact name and device ID.
 */
export function sortWorkbenchDevices<
  T extends Pick<DeviceRecord, "id" | "name"> & { lan_cloud_device_id?: string | null },
>(
  devices: readonly T[],
  manualOrder?: readonly string[] | SidebarOrderPartition
): T[] {
  const partition: SidebarOrderPartition | undefined = Array.isArray(manualOrder)
    ? manualOrder.length > 0
      ? { ids: [...manualOrder], watermark: "", revision: 0, updated_at: "" }
      : undefined
    : (manualOrder as SidebarOrderPartition | undefined)
  const fallbackCompare = (a: T, b: T) => {
    const nameA = (a.name || "").trim()
    const nameB = (b.name || "").trim()
    return (
      nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: "base" }) ||
      nameA.localeCompare(nameB) ||
      a.id.localeCompare(b.id)
    )
  }
  return sortWithOrderState(
    devices,
    (d) => canonicalOrderDeviceId(d),
    () => "",
    partition,
    fallbackCompare
  )
}

export interface SidebarSectionsModel {
  pinnedProjects: CrossDeviceProjectGroup[]
  regularProjects: CrossDeviceProjectGroup[]
  pinnedSessions: SessionSummary[]
  recentSessions: SessionSummary[]
  hiddenByFilter: boolean
}

function sessionIsActiveWork(s: SessionSummary): boolean {
  return s.state === "running" || s.state === "waiting"
}

function sortSessionsByActivity(sessions: readonly SessionSummary[]): SessionSummary[] {
  return sessions.toSorted(
    (a, b) =>
      Number(sessionIsActiveWork(b)) - Number(sessionIsActiveWork(a)) ||
      b.updated_at.localeCompare(a.updated_at) ||
      a.id.localeCompare(b.id)
  )
}

/**
 * When a user already has a saved cross-device manual `projectOrder` and creates a new project,
 * keep the exact relative order of `savedOrder` intact while prepending `createdKey` at index 0
 * ahead of any previously unranked projects from the unfiltered home project list.
 */
export function prependCreatedProjectToOrder(
  savedOrder: readonly string[] | undefined,
  unfilteredRegularKeys: readonly string[],
  createdKey: string
): string[] | undefined {
  if (!savedOrder || savedOrder.length === 0) return undefined
  const savedSet = new Set(savedOrder.filter(Boolean))
  const seen = new Set<string>([createdKey])
  const merged = [createdKey]
  for (const key of unfilteredRegularKeys) {
    if (key && !savedSet.has(key) && !seen.has(key)) {
      seen.add(key)
      merged.push(key)
    }
  }
  for (const key of savedOrder) {
    if (key && !seen.has(key)) {
      seen.add(key)
      merged.push(key)
    }
  }
  return merged
}

function sortCrossDeviceProjects(
  groups: readonly CrossDeviceProjectGroup[],
  fallbackSortMode: SortMode,
  canonicalDeviceMap: ReadonlyMap<string, string>,
  orderPartition?: SidebarOrderPartition,
  legacyFlatOrder?: readonly string[]
): CrossDeviceProjectGroup[] {
  const fallbackCompare = (a: CrossDeviceProjectGroup, b: CrossDeviceProjectGroup) =>
    compareProjectOrder(
      {
        pinned: a.pinned,
        sort_key: a.sort_key,
        hasRunning: a.hasRunning,
        emptyManual: a.manuallyCreated && a.sessions.length === 0 && a.agents.length === 0,
        updated_at: a.updated_at,
        name: a.name,
        tieKey: a.key,
      },
      {
        pinned: b.pinned,
        sort_key: b.sort_key,
        hasRunning: b.hasRunning,
        emptyManual: b.manuallyCreated && b.sessions.length === 0 && b.agents.length === 0,
        updated_at: b.updated_at,
        name: b.name,
        tieKey: b.key,
      },
      fallbackSortMode
    )

  if (orderPartition && orderPartition.ids.length > 0) {
    return sortWithOrderState(
      groups,
      (g) => canonicalProjectOrderKey(g.deviceId, g.cwd, canonicalDeviceMap),
      (g) => g.updated_at,
      orderPartition,
      fallbackCompare
    )
  }

  if (legacyFlatOrder && legacyFlatOrder.length > 0) {
    // Legacy flat array compatibility (without watermark): treat all unranked keys as newer.
    const rank = new Map<string, number>()
    for (const key of legacyFlatOrder) {
      if (key && !rank.has(key)) rank.set(key, rank.size)
    }
    return groups.toSorted((a, b) => {
      const ka = canonicalProjectOrderKey(a.deviceId, a.cwd, canonicalDeviceMap)
      const kb = canonicalProjectOrderKey(b.deviceId, b.cwd, canonicalDeviceMap)
      const ra = rank.get(ka) ?? rank.get(a.key)
      const rb = rank.get(kb) ?? rank.get(b.key)
      if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb
      if (ra === undefined && rb !== undefined) return -1
      if (ra !== undefined && rb === undefined) return 1
      return fallbackCompare(a, b)
    })
  }

  return groups.toSorted(fallbackCompare)
}

function buildFilteredProjectGroups(args: {
  devices: readonly (Pick<DeviceRecord, "id" | "name" | "presence"> & {
    lan_cloud_device_id?: string | null
  })[]
  sessions: readonly SessionSummary[]
  deviceProjectsMap: Record<string, readonly ProjectRecordView[] | undefined>
  deviceSortModes: Record<string, SortMode | undefined>
  localPins: ReadonlySet<string>
  filter: SidebarFilter
  excludedDeviceIds: ReadonlySet<string>
  tempContext?: TemporarySessionContext
  sidebarOrder?: SidebarOrderState
  projectOrder?: readonly string[]
  pinnedProjectOrder?: readonly string[]
}): {
  pinnedProjects: CrossDeviceProjectGroup[]
  regularProjects: CrossDeviceProjectGroup[]
} {
  const { devices, sessions, deviceProjectsMap, deviceSortModes, localPins, filter, excludedDeviceIds, tempContext } = args
  const deviceById = new Map(devices.map((d) => [d.id, d]))
  const isPinnedSession = (s: SessionSummary) => s.pinned || localPins.has(sessionKey(s))
  const explicitManualByDevice = new Map<string, Set<string>>()
  const allManualByDevice = new Map<string, Set<string>>()

  type DraftGroup = {
    deviceId: string
    deviceName: string
    deviceOnline: boolean
    id?: string
    key: string
    cwd: string
    name: string
    pinned: boolean
    manuallyCreated: boolean
    sort_key: string
    allDeviceProjectSessions: SessionSummary[]
    updated_at: string
  }

  const byKey = new Map<string, DraftGroup>()
  const archivedKeys = new Set<string>()

  for (const dev of devices) {
    if (excludedDeviceIds.has(dev.id)) continue
    const records = deviceProjectsMap[dev.id] ?? []
    const { byCwd: recordMap, archivedCwds, explicitManualCwds, allManualCwds } = collectCanonicalProjectRecords(
      dev.id,
      records,
      tempContext
    )
    explicitManualByDevice.set(dev.id, explicitManualCwds)
    allManualByDevice.set(dev.id, allManualCwds)
    for (const cwd of archivedCwds) {
      archivedKeys.add(`${dev.id}:${cwd}`)
    }
    for (const [cwd, rec] of recordMap) {
      const key = `${dev.id}:${cwd}`
      byKey.set(key, {
        deviceId: dev.id,
        deviceName: dev.name,
        deviceOnline: dev.presence === "online",
        id: rec.id,
        key,
        cwd,
        name: rec.name,
        pinned: rec.pinned,
        manuallyCreated: rec.manuallyCreated,
        sort_key: rec.sort_key,
        allDeviceProjectSessions: [],
        updated_at: rec.updated_at,
      })
    }
  }

  for (const s of sessions) {
    if (isSessionHiddenByMeta(s)) continue
    if (excludedDeviceIds.has(s.device_id)) continue
    const dev = deviceById.get(s.device_id)
    if (!dev) continue
    const hiddenCheckProject = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id,
      agent: s.agent,
      tempContext,
      explicitManualCwds: allManualByDevice.get(s.device_id),
    })
    if (hiddenCheckProject && archivedKeys.has(`${s.device_id}:${hiddenCheckProject}`)) continue
    const project = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id,
      agent: s.agent,
      tempContext,
      explicitManualCwds: explicitManualByDevice.get(s.device_id),
    })
    if (!project) continue
    const key = `${s.device_id}:${project}`
    let group = byKey.get(key)
    if (!group) {
      if (archivedKeys.has(key)) continue
      group = {
        deviceId: s.device_id,
        deviceName: dev.name,
        deviceOnline: dev.presence === "online",
        key,
        cwd: project,
        name: projectName(project),
        pinned: false,
        manuallyCreated: false,
        sort_key: "",
        allDeviceProjectSessions: [],
        updated_at: s.updated_at,
      }
      byKey.set(key, group)
    }
    group.allDeviceProjectSessions.push(s)
    group.updated_at = newer(group.updated_at, s.updated_at)
  }

  const visible: CrossDeviceProjectGroup[] = []
  for (const g of byKey.values()) {
    if (filter.deviceId !== "all" && g.deviceId !== filter.deviceId) continue
    const matchingAll =
      filter.agent === "all"
        ? g.allDeviceProjectSessions
        : g.allDeviceProjectSessions.filter((s) => s.agent === filter.agent)
    if (filter.agent !== "all" && matchingAll.length === 0) continue

    const sortMode = deviceSortModes[g.deviceId] ?? "recent"
    const regularSessions = sortDeviceSessions(
      matchingAll.filter((s) => !isPinnedSession(s)),
      sortMode,
      localPins
    )

    const isVisible =
      g.pinned || g.manuallyCreated
        ? filter.agent === "all" || matchingAll.length > 0
        : matchingAll.length > 0
    if (!isVisible) continue

    const agentCounts = new Map<string, number>()
    for (const s of matchingAll) {
      agentCounts.set(s.agent, (agentCounts.get(s.agent) ?? 0) + 1)
    }
    const agents: ProjectAgentSummary[] = [...agentCounts.entries()]
      .map(([agent, count]) => ({ agent, label: agentLabel(agent), count }))
      .toSorted((a, b) => b.count - a.count || a.label.localeCompare(b.label))

    visible.push({
      deviceId: g.deviceId,
      deviceName: g.deviceName,
      deviceOnline: g.deviceOnline,
      id: g.id,
      key: g.key,
      cwd: g.cwd,
      name: g.name,
      pinned: g.pinned,
      manuallyCreated: g.manuallyCreated,
      sort_key: g.sort_key,
      sessions: regularSessions,
      agents,
      hasRunning: matchingAll.some(sessionIsActiveWork),
      updated_at:
        matchingAll.reduce((acc, s) => newer(acc, s.updated_at), g.manuallyCreated ? g.updated_at : "") ||
        g.updated_at,
    })
  }

  const canonicalDeviceMap = buildDeviceCanonicalMap(devices)
  const visibleDeviceIds = new Set(visible.map((g) => g.deviceId))
  const singleVisibleDeviceId =
    filter.deviceId !== "all"
      ? filter.deviceId
      : visibleDeviceIds.size === 1
        ? [...visibleDeviceIds][0]
        : null
  const singleDeviceManual =
    singleVisibleDeviceId !== null && (deviceSortModes[singleVisibleDeviceId] ?? "recent") === "manual"
  const fallbackSortMode: SortMode = singleDeviceManual ? "manual" : "recent"
  const useLegacyCrossDeviceOrder = !args.sidebarOrder && singleVisibleDeviceId === null

  return {
    pinnedProjects: sortCrossDeviceProjects(
      visible.filter((g) => g.pinned),
      "manual",
      canonicalDeviceMap,
      args.sidebarOrder?.pinned_projects,
      useLegacyCrossDeviceOrder ? args.pinnedProjectOrder : undefined
    ),
    regularProjects: sortCrossDeviceProjects(
      visible.filter((g) => !g.pinned),
      fallbackSortMode,
      canonicalDeviceMap,
      args.sidebarOrder?.projects,
      useLegacyCrossDeviceOrder ? args.projectOrder : undefined
    ),
  }
}

/**
 * AA v2-aligned default-mode sidebar selector:
 * - Pinned: pinned projects + pinned sessions (not duplicated inside Projects / Recent)
 * - Projects: regular projects across paired/local devices, filterable by device/agent
 * - Recent: non-pinned temporary conversations (empty cwd, AA workspaces, or agent scratch subdirectories)
 */
export function buildSidebarSections(args: {
  devices: readonly (Pick<DeviceRecord, "id" | "name" | "presence"> & {
    lan_cloud_device_id?: string | null
  })[]
  sessions: readonly SessionSummary[]
  deviceProjectsMap: Record<string, readonly ProjectRecordView[] | undefined>
  deviceSortModes?: Record<string, SortMode | undefined>
  localPins?: ReadonlySet<string>
  filter?: SidebarFilter
  excludedDeviceIds?: ReadonlySet<string>
  tempContext?: TemporarySessionContext
  sidebarOrder?: SidebarOrderState
  projectOrder?: readonly string[]
  pinnedProjectOrder?: readonly string[]
}): SidebarSectionsModel {
  const localPins = args.localPins ?? new Set<string>()
  const filter = args.filter ?? DEFAULT_SIDEBAR_FILTER
  const deviceSortModes = args.deviceSortModes ?? {}
  const excludedDeviceIds = args.excludedDeviceIds ?? new Set<string>()
  const isPinnedSession = (s: SessionSummary) => s.pinned || localPins.has(sessionKey(s))

  const { pinnedProjects, regularProjects } = buildFilteredProjectGroups({
    devices: args.devices,
    sessions: args.sessions,
    deviceProjectsMap: args.deviceProjectsMap,
    deviceSortModes,
    localPins,
    filter,
    excludedDeviceIds,
    tempContext: args.tempContext,
    sidebarOrder: args.sidebarOrder,
    projectOrder: args.projectOrder,
    pinnedProjectOrder: args.pinnedProjectOrder,
  })

  const filterActive = filter.deviceId !== "all" || filter.agent !== "all"
  const hiddenByFilter =
    filterActive &&
    regularProjects.length === 0 &&
    buildFilteredProjectGroups({
      devices: args.devices,
      sessions: args.sessions,
      deviceProjectsMap: args.deviceProjectsMap,
      deviceSortModes,
      localPins,
      filter: DEFAULT_SIDEBAR_FILTER,
      excludedDeviceIds,
      tempContext: args.tempContext,
    }).regularProjects.length > 0

  const knownDeviceIds = new Set(args.devices.map((d) => d.id))
  const explicitManualByDevice = new Map<string, Set<string>>()
  const allManualByDevice = new Map<string, Set<string>>()
  const archivedByDevice = new Map<string, Set<string>>()
  for (const dev of args.devices) {
    const collected = collectCanonicalProjectRecords(
      dev.id,
      args.deviceProjectsMap[dev.id] ?? [],
      args.tempContext
    )
    explicitManualByDevice.set(dev.id, collected.explicitManualCwds)
    allManualByDevice.set(dev.id, collected.allManualCwds)
    archivedByDevice.set(dev.id, collected.archivedCwds)
  }
  const matchesFilter = (s: SessionSummary) =>
    !isSessionHiddenByMeta(s) &&
    knownDeviceIds.has(s.device_id) &&
    !excludedDeviceIds.has(s.device_id) &&
    (filter.deviceId === "all" || s.device_id === filter.deviceId) &&
    (filter.agent === "all" || s.agent === filter.agent)
  const isHiddenByProject = (s: SessionSummary) => {
    const archivedCwds = archivedByDevice.get(s.device_id)
    if (!archivedCwds || archivedCwds.size === 0) return false
    const cwd = resolveProjectCwd(s.cwd, {
      deviceId: s.device_id,
      agent: s.agent,
      tempContext: args.tempContext,
      explicitManualCwds: allManualByDevice.get(s.device_id),
    })
    return Boolean(cwd && archivedCwds.has(cwd))
  }

  // Pinned sessions stay visible even when their parent project is hidden (explicitly hidden sessions are excluded above),
  // honoring unified `sidebarOrder.pinned_sessions` when present and falling back to Connector `sort_key` ASC.
  const canonicalDeviceMap = buildDeviceCanonicalMap(args.devices)
  const rawPinnedSessions = sortDeviceSessions(
    args.sessions.filter((s) => matchesFilter(s) && isPinnedSession(s)),
    "recent",
    localPins
  )
  const pinnedSessions =
    args.sidebarOrder?.pinned_sessions && args.sidebarOrder.pinned_sessions.ids.length > 0
      ? (() => {
          const fallbackRank = new Map(rawPinnedSessions.map((s, idx) => [sessionKey(s), idx]))
          return sortWithOrderState(
            rawPinnedSessions,
            (s) => canonicalSessionOrderKey(s.device_id, s.id, canonicalDeviceMap),
            (s) => s.updated_at,
            args.sidebarOrder.pinned_sessions,
            (a, b) => (fallbackRank.get(sessionKey(a)) ?? 0) - (fallbackRank.get(sessionKey(b)) ?? 0)
          )
        })()
      : rawPinnedSessions
  const recentSessions = sortSessionsByActivity(
    args.sessions.filter(
      (s) =>
        matchesFilter(s) &&
        !isPinnedSession(s) &&
        !isHiddenByProject(s) &&
        isTemporarySession(s, args.tempContext, explicitManualByDevice.get(s.device_id))
    )
  )

  return {
    pinnedProjects,
    regularProjects,
    pinnedSessions,
    recentSessions,
    hiddenByFilter,
  }
}

/** Cap a sidebar session list while keeping the currently open session visible. */
export function capSidebarSessions<T extends Pick<SessionSummary, "id" | "device_id">>(
  items: readonly T[],
  {
    expanded,
    activeKey = null,
    limit = 8,
  }: {
    expanded: boolean
    activeKey?: string | null
    limit?: number
  }
): { visible: T[]; hiddenCount: number } {
  if (expanded || items.length <= limit) {
    return { visible: [...items], hiddenCount: 0 }
  }
  const visible = items.slice(0, limit)
  const hidden = items.slice(limit)
  const active = activeKey ? hidden.find((s) => sessionKey(s) === activeKey) : undefined
  if (active) visible.push(active)
  return { visible, hiddenCount: hidden.length - (active ? 1 : 0) }
}

/**
 * Partition a sidebar session list into always-visible preview rows and collapsible overflow slices while
 * preserving exact list order when expanded (even if the active session lives past the preview cap).
 */
export function partitionSidebarSessions<T extends Pick<SessionSummary, "id" | "device_id">>(
  items: readonly T[],
  {
    activeKey = null,
    limit = 8,
  }: {
    activeKey?: string | null
    limit?: number
  }
): {
  head: T[]
  beforeActive: T[]
  activeOverflow: T | null
  afterActive: T[]
  overflowCount: number
} {
  if (items.length <= limit) {
    return { head: [...items], beforeActive: [], activeOverflow: null, afterActive: [], overflowCount: 0 }
  }
  const head = items.slice(0, limit)
  const tail = items.slice(limit)
  const activeIdx = activeKey ? tail.findIndex((s) => sessionKey(s) === activeKey) : -1
  if (activeIdx < 0) {
    return { head, beforeActive: [], activeOverflow: null, afterActive: tail, overflowCount: tail.length }
  }
  const beforeActive = tail.slice(0, activeIdx)
  const activeOverflow = tail[activeIdx]!
  const afterActive = tail.slice(activeIdx + 1)
  return {
    head,
    beforeActive,
    activeOverflow,
    afterActive,
    overflowCount: beforeActive.length + afterActive.length,
  }
}

/**
 * Whether a device is a remote encrypted device whose projects & conversations live behind its own
 * dedicated E2EE mesh tunnel (not in the global Page 1 sidebar).
 * Desktop's own local Connector (`is_local` / `isLocalDevice`) speaks loopback `127.0.0.1` and stays on Page 1.
 */
export function isRemoteEncryptedDevice(
  dev: Pick<DeviceRecord, "id" | "mode_hint" | "is_local" | "is_lan">,
  opts: { isLocalDevice?: (id: string) => boolean; hasTrust?: boolean } = {}
): boolean {
  const local = Boolean(dev.is_local || dev.is_lan || opts.isLocalDevice?.(dev.id))
  if (local) return false
  return dev.mode_hint === "encrypted" || Boolean(opts.hasTrust)
}
