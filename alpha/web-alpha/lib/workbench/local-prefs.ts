"use client"

// Small per-account workbench preferences kept in localStorage (they are UI memory, not secrets): pinned
// conversations (the Connector has no pin RPC yet, so pins live in this browser and are merged with
// `SessionSummary.pinned`), the last new-conversation choice (device → agent → directory), which devices are expanded
// in the sidebar, and whether the conversation's side panel is open.
//
// Shared preference defaults, enum normalization, and versioned migration (`__schemaVersion`) align 1:1 with
// `alpha/contracts/aa-v3/client-config.json` via `@/lib/config/client-config-contract`.

import { useCallback, useSyncExternalStore } from "react"

import type { SelectionValue } from "@/lib/aap/web-client"
import {
  CLIENT_CONFIG_DEFAULTS,
  CLIENT_CONFIG_SCHEMA_VERSION,
  DEFAULT_CHAT_DETAIL,
  DEFAULT_CHAT_SEND_WHILE_RUNNING,
  DEFAULT_SUBAGENT_DETAIL,
  normalizeChatDetail,
  normalizeSendWhileRunning,
  normalizeSubagentDetail,
  type ChatDetail,
  type SendWhileRunningMode,
  type SubagentDetail,
} from "@/lib/config/client-config-contract"
import { DEFAULT_PANEL_TABS, normalizePanelTabs, type PanelTabSpec } from "./panel-tabs"

export { DEFAULT_CHAT_DETAIL, DEFAULT_SUBAGENT_DETAIL }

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

export interface WorkbenchLocalPrefs {
  pins: string[]
  lastStart: LastStart | null
  /** The conversation side panel: whether it is open, which tabs it holds, and the active tab's id. */
  panel: { open: boolean; tabs: PanelTabSpec[]; active: string | null }
  /** 展开程度 (Effi Cloud's chat preference): how much of a turn's steps starts unfolded (defaults to `"normal"`). */
  detail?: ChatDetail
  /** Side panel subagent 展开程度: how much of a subagent's steps starts unfolded in the right panel (defaults to `"verbose"`). */
  subagentDetail?: SubagentDetail
  /** Default Enter behavior while a turn is running: queue after current turn (default) or steer immediately. */
  sendWhileRunning?: SendWhileRunningMode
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
  groupsSectionOpen?: boolean
  groupsDrill?: boolean
  pinnedSectionOpen?: boolean
  projectsSectionOpen?: boolean
  recentSectionOpen?: boolean
  unassignedSectionOpen?: boolean
  expandedProjects?: string[]
  /** Cross-device manual ordering of regular sidebar project keys (`${deviceId}:${cwd}`). */
  projectOrder?: string[]
  /** Cross-device manual ordering of pinned sidebar project keys (`${deviceId}:${cwd}`). */
  pinnedProjectOrder?: string[]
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

const SCHEMA_VERSION_KEY = "__schemaVersion"

const DEPRECATED_V0_KEYS: ReadonlySet<string> = new Set([
  "configByAgent",
  "pinMobileAddressBar",
])

const KNOWN_WORKBENCH_PREFS_KEYS: ReadonlySet<string> = new Set<keyof WorkbenchLocalPrefs>([
  "pins",
  "lastStart",
  "panel",
  "detail",
  "subagentDetail",
  "sendWhileRunning",
  "headerBlur",
  "autoReorderSessionOnSend",
  "autoReorderProjectOnSend",
  "notificationsEnabled",
  "notifyOnApproval",
  "notifyOnQuestion",
  "notifyQuestionSound",
  "notifyOnComplete",
  "notifyOnError",
  "notifySharedActivity",
  "notifySound",
  "notifyOnlyWhenBackground",
  "webPushEnabled",
  "expandedDevices",
  "collapsedProjects",
  "devicesSectionOpen",
  "groupsSectionOpen",
  "groupsDrill",
  "pinnedSectionOpen",
  "projectsSectionOpen",
  "recentSectionOpen",
  "unassignedSectionOpen",
  "expandedProjects",
  "projectOrder",
  "pinnedProjectOrder",
  "showHints",
  "dismissedHints",
  "lastHintShownId",
  "hintDismissPrompted",
  "lastHintDismissedAt",
  "startedConversationsCount",
])

const DEFAULTS: WorkbenchLocalPrefs = {
  pins: [],
  lastStart: null,
  panel: { open: false, tabs: [...DEFAULT_PANEL_TABS], active: DEFAULT_PANEL_TABS[0]!.id },
  detail: DEFAULT_CHAT_DETAIL,
  subagentDetail: DEFAULT_SUBAGENT_DETAIL,
  sendWhileRunning: DEFAULT_CHAT_SEND_WHILE_RUNNING,
  autoReorderSessionOnSend: CLIENT_CONFIG_DEFAULTS["chat.auto_reorder_session_on_send"],
  autoReorderProjectOnSend: CLIENT_CONFIG_DEFAULTS["chat.auto_reorder_project_on_send"],
  notificationsEnabled: CLIENT_CONFIG_DEFAULTS["notifications.push_enabled"],
  notifyOnApproval: CLIENT_CONFIG_DEFAULTS["notifications.on_approval"],
  notifyOnQuestion: CLIENT_CONFIG_DEFAULTS["notifications.on_question"],
  notifyQuestionSound: CLIENT_CONFIG_DEFAULTS["notifications.question_sound"],
  notifyOnComplete: CLIENT_CONFIG_DEFAULTS["notifications.on_complete"],
  notifyOnError: CLIENT_CONFIG_DEFAULTS["notifications.on_error"],
  notifySharedActivity: CLIENT_CONFIG_DEFAULTS["notifications.shared_activity"],
  notifySound: CLIENT_CONFIG_DEFAULTS["notifications.sound"],
  notifyOnlyWhenBackground: CLIENT_CONFIG_DEFAULTS["notifications.only_when_background"],
  expandedDevices: [],
  collapsedProjects: [],
  devicesSectionOpen: true,
  groupsSectionOpen: true,
  groupsDrill: false,
  pinnedSectionOpen: true,
  projectsSectionOpen: true,
  recentSectionOpen: true,
  unassignedSectionOpen: true,
  expandedProjects: [],
  projectOrder: [],
  pinnedProjectOrder: [],
}

interface CachedAccountPrefs {
  readonly prefs: WorkbenchLocalPrefs
  readonly schemaVersion: number
  /** Unknown top-level fields captured from future schemas (`__schemaVersion > 1`) so writes never drop them. */
  readonly preservedUnknown: Readonly<Record<string, unknown>>
}

const listeners = new Set<() => void>()
const cache = new Map<string, CachedAccountPrefs>()
let lastStorageRef: Storage | null | undefined

const storageKey = (accountId: string) => `aa-v3.workbench.${accountId}`

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage ?? null
  } catch {
    return null
  }
}

function syncStorageRef(storage: Storage | null): void {
  if (storage !== lastStorageRef) {
    cache.clear()
    lastStorageRef = storage
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseSchemaVersion(raw: Record<string, unknown>): number {
  const value = raw[SCHEMA_VERSION_KEY]
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0
}

function normalizeKnownPrefs(raw: Record<string, unknown>): WorkbenchLocalPrefs {
  const known: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (KNOWN_WORKBENCH_PREFS_KEYS.has(k) && v !== undefined) {
      known[k] = v
    }
  }
  const merged = { ...DEFAULTS, ...(known as Partial<WorkbenchLocalPrefs>) }

  // Normalize shared contract enum fields so invalid/legacy values safely fall back to SSOT defaults.
  merged.detail = normalizeChatDetail(known.detail)
  merged.subagentDetail = normalizeSubagentDetail(known.subagentDetail)
  merged.sendWhileRunning = normalizeSendWhileRunning(known.sendWhileRunning)

  // Normalize shared contract boolean fields when present with non-boolean garbage.
  if (known.autoReorderSessionOnSend !== undefined && typeof known.autoReorderSessionOnSend !== "boolean") {
    merged.autoReorderSessionOnSend = CLIENT_CONFIG_DEFAULTS["chat.auto_reorder_session_on_send"]
  }
  if (known.autoReorderProjectOnSend !== undefined && typeof known.autoReorderProjectOnSend !== "boolean") {
    merged.autoReorderProjectOnSend = CLIENT_CONFIG_DEFAULTS["chat.auto_reorder_project_on_send"]
  }
  if (known.notificationsEnabled !== undefined && typeof known.notificationsEnabled !== "boolean") {
    merged.notificationsEnabled = CLIENT_CONFIG_DEFAULTS["notifications.push_enabled"]
  }
  if (known.notifyOnApproval !== undefined && typeof known.notifyOnApproval !== "boolean") {
    merged.notifyOnApproval = CLIENT_CONFIG_DEFAULTS["notifications.on_approval"]
  }
  if (known.notifyOnQuestion !== undefined && typeof known.notifyOnQuestion !== "boolean") {
    merged.notifyOnQuestion = CLIENT_CONFIG_DEFAULTS["notifications.on_question"]
  }
  if (known.notifyQuestionSound !== undefined && typeof known.notifyQuestionSound !== "boolean") {
    merged.notifyQuestionSound = CLIENT_CONFIG_DEFAULTS["notifications.question_sound"]
  }
  if (known.notifyOnComplete !== undefined && typeof known.notifyOnComplete !== "boolean") {
    merged.notifyOnComplete = CLIENT_CONFIG_DEFAULTS["notifications.on_complete"]
  }
  if (known.notifyOnError !== undefined && typeof known.notifyOnError !== "boolean") {
    merged.notifyOnError = CLIENT_CONFIG_DEFAULTS["notifications.on_error"]
  }
  if (known.notifySharedActivity !== undefined && typeof known.notifySharedActivity !== "boolean") {
    merged.notifySharedActivity = CLIENT_CONFIG_DEFAULTS["notifications.shared_activity"]
  }
  if (known.notifySound !== undefined && typeof known.notifySound !== "boolean") {
    merged.notifySound = CLIENT_CONFIG_DEFAULTS["notifications.sound"]
  }
  if (known.notifyOnlyWhenBackground !== undefined && typeof known.notifyOnlyWhenBackground !== "boolean") {
    merged.notifyOnlyWhenBackground = CLIENT_CONFIG_DEFAULTS["notifications.only_when_background"]
  }

  if (isPlainRecord(raw.panel)) {
    const panel = normalizePanelTabs(raw.panel.tabs, raw.panel.tab, raw.panel.active)
    merged.panel = { open: Boolean(raw.panel.open), ...panel }
  } else {
    merged.panel = { open: false, tabs: [...DEFAULT_PANEL_TABS], active: DEFAULT_PANEL_TABS[0]!.id }
  }

  return merged
}

function serializeEntry(entry: CachedAccountPrefs): string {
  const payload: Record<string, unknown> = {
    ...(entry.schemaVersion > CLIENT_CONFIG_SCHEMA_VERSION ? entry.preservedUnknown : {}),
    ...entry.prefs,
    [SCHEMA_VERSION_KEY]: entry.schemaVersion,
  }
  return JSON.stringify(payload)
}

function readEntry(accountId: string): CachedAccountPrefs {
  const storage = getStorage()
  syncStorageRef(storage)

  const hit = cache.get(accountId)
  if (hit) return hit

  let entry: CachedAccountPrefs = {
    prefs: DEFAULTS,
    schemaVersion: CLIENT_CONFIG_SCHEMA_VERSION,
    preservedUnknown: {},
  }

  try {
    const raw = storage?.getItem(storageKey(accountId))
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (isPlainRecord(parsed)) {
        const storedVersion = parseSchemaVersion(parsed)
        if (storedVersion > CLIENT_CONFIG_SCHEMA_VERSION) {
          // Forward-compatibility / downgrade protection: skip all migrations, retain the higher
          // schema version, and preserve unknown future top-level fields intact on subsequent writes.
          const preservedUnknown: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(parsed)) {
            if (k !== SCHEMA_VERSION_KEY && !KNOWN_WORKBENCH_PREFS_KEYS.has(k)) {
              preservedUnknown[k] = v
            }
          }
          entry = {
            prefs: normalizeKnownPrefs(parsed),
            schemaVersion: storedVersion,
            preservedUnknown,
          }
        } else if (storedVersion < CLIENT_CONFIG_SCHEMA_VERSION) {
          // v0 -> v1 migration: drop deprecated v0 keys (`configByAgent`, `pinMobileAddressBar`),
          // migrate legacy single `panel.tab` into `panel.tabs`/`panel.active`, and normalize enums.
          const cleaned: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(parsed)) {
            if (k !== SCHEMA_VERSION_KEY && !DEPRECATED_V0_KEYS.has(k)) {
              cleaned[k] = v
            }
          }
          entry = {
            prefs: normalizeKnownPrefs(cleaned),
            schemaVersion: CLIENT_CONFIG_SCHEMA_VERSION,
            preservedUnknown: {},
          }
          try {
            storage?.setItem(storageKey(accountId), serializeEntry(entry))
          } catch {
            // Private mode or read-only storage: keep migrated entry in memory.
          }
        } else {
          // Current schema (v1): skip one-time v0->v1 migration and keep reads side-effect-free.
          entry = {
            prefs: normalizeKnownPrefs(parsed),
            schemaVersion: CLIENT_CONFIG_SCHEMA_VERSION,
            preservedUnknown: {},
          }
        }
      }
    }
  } catch {
    entry = {
      prefs: DEFAULTS,
      schemaVersion: CLIENT_CONFIG_SCHEMA_VERSION,
      preservedUnknown: {},
    }
  }

  cache.set(accountId, entry)
  return entry
}

function read(accountId: string): WorkbenchLocalPrefs {
  return readEntry(accountId).prefs
}

/** Read the current local workbench preferences for an account (migrating v0 -> v1 on first read). */
export function readLocalPrefs(accountId: string): WorkbenchLocalPrefs {
  return read(accountId)
}

/** Read the active schema version of an account's stored workbench preferences. */
export function getLocalPrefsSchemaVersion(accountId: string): number {
  return readEntry(accountId).schemaVersion
}

/** Clear the in-memory cache (primarily for isolated unit tests). */
export function clearLocalPrefsCache(): void {
  cache.clear()
}

export function updateLocalPrefs(
  accountId: string,
  patch: Partial<WorkbenchLocalPrefs> | ((prev: WorkbenchLocalPrefs) => Partial<WorkbenchLocalPrefs>)
) {
  const prevEntry = readEntry(accountId)
  const rawPatch = typeof patch === "function" ? patch(prevEntry.prefs) : patch
  const merged: WorkbenchLocalPrefs = { ...prevEntry.prefs, ...rawPatch }
  const next: WorkbenchLocalPrefs = {
    ...merged,
    detail: normalizeChatDetail(merged.detail),
    subagentDetail: normalizeSubagentDetail(merged.subagentDetail),
    sendWhileRunning: normalizeSendWhileRunning(merged.sendWhileRunning),
  }
  const nextEntry: CachedAccountPrefs = {
    prefs: next,
    schemaVersion: prevEntry.schemaVersion,
    preservedUnknown: prevEntry.preservedUnknown,
  }
  cache.set(accountId, nextEntry)
  try {
    getStorage()?.setItem(storageKey(accountId), serializeEntry(nextEntry))
  } catch {
    // Private mode or quota: the in-memory copy still serves this tab.
  }
  for (const l of listeners) l()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key.startsWith("aa-v3.workbench.")) {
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
