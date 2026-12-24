"use client"

// Small per-account workbench preferences kept in localStorage (they are UI memory, not secrets): pinned
// conversations (the Connector has no pin RPC yet, so pins live in this browser and are merged with
// `SessionSummary.pinned`), the last new-conversation choice (device → agent → directory), which devices are expanded
// in the sidebar, and whether the conversation's side panel is open.

import { useCallback, useSyncExternalStore } from "react"

import type { SelectionValue } from "@/lib/aap/web-client"
import type { SidebarOrderState } from "@/lib/workbench/drag-reorder"
import { DEFAULT_PANEL_TABS, normalizePanelTabs, type PanelTabSpec } from "./panel-tabs"

export interface LastStart {
  deviceId: string
  agent?: string
  /** Per device: the last working directory used there. */
  cwdByDevice?: Record<string, string>
  /** Per device: the last agent used there. */
  agentByDevice?: Record<string, string>
  /** Per `${deviceId}:${agent}`: the last config selections picked on `/new` (model, effort, permission, toggles). */
  configByDeviceAgent?: Record<string, Record<string, SelectionValue>>
}

export const DEFAULT_CHAT_DETAIL = "normal" as const
export const DEFAULT_SUBAGENT_DETAIL = "verbose" as const

export interface WorkbenchLocalPrefs {
  pins: string[]
  lastStart: LastStart | null
  /** The conversation side panel: whether it is open, which tabs it holds, and the active tab's id. */
  panel: { open: boolean; tabs: PanelTabSpec[]; active: string | null }
  /** 展开程度 (Effi Cloud's chat preference): how much of a turn's steps starts unfolded (defaults to `"normal"`). */
  detail?: "minimal" | "compact" | "normal" | "verbose"
  /** Side panel subagent 展开程度: how much of a subagent's steps starts unfolded in the right panel (defaults to `"verbose"`). */
  subagentDetail?: "minimal" | "compact" | "normal" | "verbose"
  /** Default Enter behavior while a turn is running: queue after current turn (default) or steer immediately. */
  sendWhileRunning?: "queue" | "steer"
  /** Progressive frosted blur behind top overlay headers (defaults to true; false renders opacity gradient only). */
  headerBlur?: boolean
  /** In manual sort mode, move a conversation to the first slot of its project when sending a message (defaults to true). */
  autoReorderSessionOnSend?: boolean
  /** In manual sort mode, move a project to the first slot of the project list when sending a message (defaults to true). */
  autoReorderProjectOnSend?: boolean
  /** Master toggle for desktop/browser live notifications and unread badge updates (defaults to true). */
  notificationsEnabled?: boolean
  /** Notify when an Agent session or Orches run awaits approval / confirmation (defaults to true). */
  notifyOnApproval?: boolean
  /** Notify when an Agent asks a non-blocking question (defaults to true, silent by default). */
  notifyOnQuestion?: boolean
  /** Play notification sound for non-blocking Agent questions (defaults to false). */
  notifyQuestionSound?: boolean
  /** Notify when a running turn finishes (defaults to true). */
  notifyOnComplete?: boolean
  /** Notify when an Agent session or Orches run fails with an error (defaults to true). */
  notifyOnError?: boolean
  /** Receive alerts & unread badges for collaborator activity on own devices and events on shared devices (defaults to false). */
  notifySharedActivity?: boolean
  /** Play a subtle Web Audio chime on notifications (defaults to true). */
  notifySound?: boolean
  /** Suppress notifications for a conversation that is currently open in a focused window (defaults to true). */
  notifyOnlyWhenBackground?: boolean
  /** Subscribe this browser / PWA to server-sent Web Push notifications (opt-in, defaults to false). */
  webPushEnabled?: boolean
  expandedDevices?: string[]
  collapsedProjects?: string[]
  devicesSectionOpen?: boolean
  pinnedSectionOpen?: boolean
  projectsSectionOpen?: boolean
  recentSectionOpen?: boolean
  unassignedSectionOpen?: boolean
  expandedProjects?: string[]
  /** Cross-device manual ordering of regular sidebar project keys (`${deviceId}:${cwd}`). */
  projectOrder?: string[]
  /** Cross-device manual ordering of pinned sidebar project keys (`${deviceId}:${cwd}`). */
  pinnedProjectOrder?: string[]
  /** Unified versioned sidebar order state replicated across owned Connectors. */
  sidebarOrder?: SidebarOrderState
  /** Master toggle for subtle bottom hints on `/new` (defaults to true). */
  showHints?: boolean
  /** Hint IDs permanently dismissed by the user (via "Got it" or dismiss). */
  dismissedHints?: string[]
  /** Most recently shown hint ID, used to rotate cleanly on every `/new` visit. */
  lastHintShownId?: string
  /** Whether the first-time close choice dialog ("only this tip" vs "turn off on this device") has been answered. */
  hintDismissPrompted?: boolean
  /** Legacy timestamp of the most recent hint dismissal (kept for forward/backward storage compatibility). */
  lastHintDismissedAt?: number
  /** Local counter of conversations started from this client (combined with live session count for progressive hints). */
  startedConversationsCount?: number
}

const DEFAULTS: WorkbenchLocalPrefs = {
  pins: [],
  lastStart: null,
  panel: { open: false, tabs: [...DEFAULT_PANEL_TABS], active: DEFAULT_PANEL_TABS[0]!.id },
  expandedDevices: [],
  collapsedProjects: [],
  devicesSectionOpen: true,
  pinnedSectionOpen: true,
  projectsSectionOpen: true,
  recentSectionOpen: true,
  unassignedSectionOpen: true,
  expandedProjects: [],
  projectOrder: [],
  pinnedProjectOrder: [],
}

const listeners = new Set<() => void>()
const cache = new Map<string, WorkbenchLocalPrefs>()

const storageKey = (accountId: string) => `aa-v3.workbench.${accountId}`

function read(accountId: string): WorkbenchLocalPrefs {
  const hit = cache.get(accountId)
  if (hit) return hit
  let value = DEFAULTS
  try {
    const raw = window.localStorage.getItem(storageKey(accountId))
    if (raw) {
      // Legacy keys (`configByAgent`, `pinMobileAddressBar`) are dropped on read and not written back.
      const saved = JSON.parse(raw) as Partial<WorkbenchLocalPrefs> & {
        configByAgent?: unknown
        pinMobileAddressBar?: unknown
        // Before tabs, the panel stored one `tab` id ("files", "plan", …).
        panel?: { open?: unknown; tabs?: unknown; active?: unknown; tab?: unknown }
      }
      delete saved.configByAgent
      delete saved.pinMobileAddressBar
      value = { ...DEFAULTS, ...saved }
      if (saved.panel) {
        const panel = normalizePanelTabs(saved.panel.tabs, saved.panel.tab, saved.panel.active)
        value = { ...value, panel: { open: Boolean(saved.panel.open), ...panel } }
      }
    }
  } catch {
    value = DEFAULTS
  }
  cache.set(accountId, value)
  return value
}

export function updateLocalPrefs(
  accountId: string,
  patch: Partial<WorkbenchLocalPrefs> | ((prev: WorkbenchLocalPrefs) => Partial<WorkbenchLocalPrefs>)
) {
  const prev = read(accountId)
  const next = { ...prev, ...(typeof patch === "function" ? patch(prev) : patch) }
  cache.set(accountId, next)
  try {
    window.localStorage.setItem(storageKey(accountId), JSON.stringify(next))
  } catch {
    // Private mode or quota: the in-memory copy still serves this tab.
  }
  for (const l of listeners) l()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  const onStorage = (e: StorageEvent) => {
    if (e.key?.startsWith("aa-v3.workbench.")) {
      cache.clear()
      listener()
    }
  }
  window.addEventListener("storage", onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("storage", onStorage)
  }
}

const OFFLINE_PREFS_ACCOUNT_ID = "local::offline"

/** The account's local workbench preferences and a setter (defaults to offline local namespace when unsigned-in). */
export function useLocalPrefs(accountId: string | null | undefined) {
  const key = accountId || OFFLINE_PREFS_ACCOUNT_ID
  const prefs = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => DEFAULTS
  )
  const update = useCallback(
    (patch: Partial<WorkbenchLocalPrefs> | ((prev: WorkbenchLocalPrefs) => Partial<WorkbenchLocalPrefs>)) => {
      updateLocalPrefs(key, patch)
    },
    [key]
  )
  return [prefs, update] as const
}

/** Toggle one entry of a string list (pins, expanded devices). */
export function toggleIn(list: string[], value: string, on?: boolean): string[] {
  const has = list.includes(value)
  const want = on ?? !has
  if (want === has) return list
  return want ? [...list, value] : list.filter((v) => v !== value)
}

/**
 * Immediately persist navigation context picked on `/new` (device, agent, directory)
 * so the next visit defaults to the same workspace context even if no conversation was created yet.
 * - `cwd`: `string` sets the directory for `deviceId`; `null` clears it (temporary / no project); `undefined` leaves it unchanged.
 * - Note: AAP session selections (model, thinking, permission mode) are intentionally NOT persisted in browser localStorage;
 *   Connector's per-device `last_session_config` and live agent settings are the single source of truth.
 */
export function rememberStartSelection(
  prev: LastStart | null,
  patch: {
    deviceId: string
    agent?: string | null
    cwd?: string | null
  }
): LastStart {
  const { deviceId, agent, cwd } = patch
  const dirs = { ...(prev?.cwdByDevice ?? {}) }
  if (typeof cwd === "string" && cwd.length > 0) dirs[deviceId] = cwd
  else if (cwd === null) delete dirs[deviceId]

  const agentByDevice = { ...(prev?.agentByDevice ?? {}) }
  if (agent) agentByDevice[deviceId] = agent

  const resolvedAgent = agent ?? agentByDevice[deviceId] ?? prev?.agent

  return {
    deviceId,
    ...(resolvedAgent ? { agent: resolvedAgent } : {}),
    agentByDevice,
    cwdByDevice: dirs,
  }
}

/** Remember a started conversation's device, agent and directory for the next one. */
/** `cwd`: the directory used (null: no project / temporary chat; undefined: unchanged). */
export function rememberStart(prev: LastStart | null, deviceId: string, agent: string, cwd?: string | null): LastStart {
  return rememberStartSelection(prev, { deviceId, agent, cwd })
}
