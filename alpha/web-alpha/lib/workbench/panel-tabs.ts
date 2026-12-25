// The conversation side panel's tabs: which views are open, in what order, and which one is showing. Users add and
// close tabs the way a browser does ("+" opens a blank tab whose new-tab page lists what can be opened); a terminal
// tab carries the device terminal it is bound to, so the binding can be saved with the conversation on the device.

import type { SessionLayout, SessionLayoutTab } from "@/lib/generated/device"
import { stripEphemeralPreviewAuth } from "@/lib/workbench/side-browser-url"
import { canonicalFileTabPathKey, stripWindowsUriLeadingSlash } from "@/lib/workbench/tree"

export type PanelViewKind = "blank" | "files" | "diff" | "terminal" | "file" | "subagent" | "browser" | "btw"

/** What a blank tab's new-tab page offers, in the order it lists them (plus the terminal). */
export const PANEL_VIEW_KINDS: readonly PanelViewKind[] = ["files", "diff", "terminal"]

export interface PanelTabSpec {
  id: string
  kind: PanelViewKind
  /** The device terminal a terminal tab is attached to (once it has been created). */
  terminalId?: string
  /** The file a file tab shows. */
  path?: string
  /** Optional 1-based line number to jump to & highlight when opened from a citation/link. */
  line?: number
  /** Monotonic counter bumped when jumping to a line on an already-open file tab. */
  lineNonce?: number
  /** The subagent slot / part id a subagent tab shows. */
  subagentId?: string
  /** Display label for a subagent or browser tab before/after its content hydrates. */
  title?: string
  /** Current URL of an embedded Desktop side-browser tab. */
  url?: string
}

/** Kinds that are open at most once; blank, terminal, and browser tabs may be opened again and again. */
const SINGLETON_KINDS: ReadonlySet<PanelViewKind> = new Set(["files", "diff", "btw"])

/**
 * Kinds kept only in this client, never in the layout saved with the conversation on the device: side questions
 * (`/btw`), whose answers live only as long as the page. Older Connectors would also reject the kind.
 */
const LOCAL_ONLY_KINDS: ReadonlySet<PanelViewKind> = new Set(["btw"])

export function isLocalOnlyPanelKind(kind: PanelViewKind): boolean {
  return LOCAL_ONLY_KINDS.has(kind)
}

/**
 * Open a local-only view: its open tab gets the focus, else it takes the place of the active new-tab page (the device
 * then forgets that blank tab: `closedBlankId`), else it is added. The new tab gets a fresh id, so a layout still
 * carrying the blank tab cannot collide with it.
 */
export function openLocalOnlyTab(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  kind: PanelViewKind,
  newId: () => string
): { tabs: PanelTabSpec[]; active: string | null; closedBlankId: string | null } {
  const open = tabs.find((tab) => tab.kind === kind)
  if (open) return { tabs: [...tabs], active: open.id, closedBlankId: null }
  const blank = tabs.find((tab) => tab.id === active && tab.kind === "blank")
  if (!blank) return { ...addPanelTab(tabs, active, kind, newId), closedBlankId: null }
  const created: PanelTabSpec = { id: kind, kind }
  return { tabs: tabs.map((tab) => (tab.id === blank.id ? created : tab)), active: created.id, closedBlankId: blank.id }
}

/** The tabs of `tabs` that the device keeps (everything but the local-only ones). */
export function syncedPanelTabs(tabs: readonly PanelTabSpec[]): PanelTabSpec[] {
  return tabs.filter((tab) => !isLocalOnlyPanelKind(tab.kind))
}

/**
 * The device's tabs with this client's local-only tabs (from `localTabs`) put back where they were: right after the
 * tab they followed, or first when that tab is gone. A remote tab of the same id wins.
 */
export function withLocalOnlyTabs(
  localTabs: readonly PanelTabSpec[],
  remoteTabs: readonly PanelTabSpec[]
): PanelTabSpec[] {
  const merged = [...remoteTabs]
  for (let i = 0; i < localTabs.length; i++) {
    const tab = localTabs[i]!
    if (!isLocalOnlyPanelKind(tab.kind) || merged.some((t) => t.id === tab.id)) continue
    if (SINGLETON_KINDS.has(tab.kind) && merged.some((t) => t.kind === tab.kind)) continue
    let at = 0
    for (let j = i - 1; j >= 0; j--) {
      const idx = merged.findIndex((t) => t.id === localTabs[j]!.id)
      if (idx >= 0) {
        at = idx + 1
        break
      }
    }
    merged.splice(at, 0, tab)
  }
  return merged
}

export const DEFAULT_PANEL_TABS: readonly PanelTabSpec[] = [{ id: "blank:home", kind: "blank" }]

const URL_SHORTHAND_RE =
  /^(?:https?:\/\/\S+|:\d{1,5}(?:\/\S*)?|(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/\S*)?)$/i

/** Detect when a new-tab search query is meant to open directly in the Desktop side browser. */
export function isUrlLikeQuery(raw: string): boolean {
  const q = raw.trim()
  if (!q || /\s/.test(q)) return false
  return URL_SHORTHAND_RE.test(q)
}

export function isPanelViewKind(value: unknown): value is PanelViewKind {
  return (
    typeof value === "string" &&
    (value === "blank" ||
      value === "file" ||
      value === "subagent" ||
      value === "browser" ||
      value === "btw" ||
      (PANEL_VIEW_KINDS as readonly string[]).includes(value))
  )
}

/** `"plan"` and `"overview"` were earlier tab ids; both land on the blank tab, which now holds that content. */
function migrateLegacyKind(value: unknown): PanelViewKind | null {
  if (value === "plan" || value === "overview") return "blank"
  return isPanelViewKind(value) ? value : null
}

function parseTab(raw: unknown): PanelTabSpec | null {
  if (!raw || typeof raw !== "object") return null
  const { id, kind, terminalId, path, subagentId, title, url } = raw as {
    id?: unknown
    kind?: unknown
    terminalId?: unknown
    path?: unknown
    subagentId?: unknown
    title?: unknown
    url?: unknown
  }
  if (typeof id !== "string" || id === "" || !isPanelViewKind(kind)) return null
  if (kind === "file") {
    if (typeof path !== "string" || path === "") return null
    const repaired = stripWindowsUriLeadingSlash(path)
    return repaired ? { id, kind, path: repaired } : null
  }
  if (kind === "subagent") {
    if (typeof subagentId !== "string" || subagentId === "") return null
    return typeof title === "string" && title !== "" ? { id, kind, subagentId, title } : { id, kind, subagentId }
  }
  if (kind === "browser") {
    return {
      id,
      kind,
      ...(typeof url === "string" && url !== "" ? { url } : {}),
      ...(typeof title === "string" && title !== "" ? { title } : {}),
    }
  }
  return typeof terminalId === "string" && terminalId !== "" ? { id, kind, terminalId } : { id, kind }
}

/**
 * The stored tab set (or a legacy single `tab` id) as tabs plus the active tab. Tabs of unknown shape are dropped,
 * duplicate ids and a second singleton tab of the same kind are skipped; an explicitly saved empty array stays empty
 * (no tabs open), while missing/unreadable storage falls back to a blank tab.
 */
export function normalizePanelTabs(
  rawTabs: unknown,
  legacyTab?: unknown,
  preferredActive?: unknown
): { tabs: PanelTabSpec[]; active: string | null } {
  const tabs: PanelTabSpec[] = []
  if (Array.isArray(rawTabs)) {
    for (const raw of rawTabs) {
      const tab = parseTab(raw)
      if (!tab || tabs.some((t) => t.id === tab.id)) continue
      if (SINGLETON_KINDS.has(tab.kind) && tabs.some((t) => t.kind === tab.kind)) continue
      if (
        tab.kind === "file" &&
        tab.path &&
        tabs.some((t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === canonicalFileTabPathKey(tab.path!))
      ) {
        continue
      }
      tabs.push(tab)
    }
    if (tabs.length === 0) return { tabs: [], active: null }
  }
  if (tabs.length === 0) {
    const legacyKind = migrateLegacyKind(legacyTab)
    if (legacyKind) tabs.push({ id: legacyKind === "blank" ? "blank:home" : legacyKind, kind: legacyKind })
  }
  if (tabs.length === 0) {
    return { tabs: [...DEFAULT_PANEL_TABS], active: DEFAULT_PANEL_TABS[0]!.id }
  }
  const active =
    typeof preferredActive === "string" && tabs.some((t) => t.id === preferredActive) ? preferredActive : tabs[0]!.id
  return { tabs, active }
}

/** Open a file in a new tab, or focus the tab already showing it (updating target line when given). */
export function addFileTab(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  path: string,
  newId: () => string,
  line?: number
): { tabs: PanelTabSpec[]; active: string } {
  const repaired = stripWindowsUriLeadingSlash(path)
  const validLine = typeof line === "number" && Number.isFinite(line) && line > 0 ? Math.floor(line) : undefined
  const targetKey = canonicalFileTabPathKey(repaired)
  const existing = tabs.find(
    (t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === targetKey
  )
  if (existing) {
    if (validLine !== undefined) {
      const nextNonce = (existing.lineNonce ?? 0) + 1
      return {
        tabs: tabs.map((t) =>
          t.id === existing.id ? { ...t, line: validLine, lineNonce: nextNonce } : t
        ),
        active: existing.id,
      }
    }
    return { tabs: [...tabs], active: existing.id }
  }
  const id = newId()
  return {
    tabs: [
      ...tabs,
      {
        id,
        kind: "file",
        path: repaired,
        ...(validLine !== undefined ? { line: validLine, lineNonce: 1 } : {}),
      },
    ],
    active: id,
  }
}

/** Open a subagent in a new tab, or focus the tab already showing it. */
export function addSubagentTab(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  subagentId: string,
  title: string | undefined,
  newId: () => string
): { tabs: PanelTabSpec[]; active: string } {
  const cleanTitle = title?.trim() || undefined
  const existing = tabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)
  if (existing) {
    const nextTabs =
      cleanTitle && !existing.title
        ? tabs.map((t) => (t.id === existing.id ? { ...t, title: cleanTitle } : t))
        : [...tabs]
    return { tabs: nextTabs, active: existing.id }
  }
  const id = newId()
  return {
    tabs: [...tabs, { id, kind: "subagent", subagentId, ...(cleanTitle ? { title: cleanTitle } : {}) }],
    active: id,
  }
}

/** Open a new Desktop side-browser tab (optionally preloaded with a URL). */
export function addBrowserTab(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  url: string | undefined,
  title: string | undefined,
  newId: () => string
): { tabs: PanelTabSpec[]; active: string } {
  const cleanUrl = url?.trim() || undefined
  const cleanTitle = title?.trim() || undefined
  const current = tabs.find((t) => t.id === active)
  // If we're currently on a blank tab, reuse it in place like navigating a browser new-tab page.
  if (current && current.kind === "blank") {
    return {
      tabs: tabs.map((t) =>
        t.id === current.id
          ? {
              id: t.id,
              kind: "browser",
              ...(cleanUrl ? { url: cleanUrl } : {}),
              ...(cleanTitle ? { title: cleanTitle } : {}),
            }
          : t
      ),
      active: current.id,
    }
  }
  const id = newId()
  return {
    tabs: [
      ...tabs,
      {
        id,
        kind: "browser",
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(cleanTitle ? { title: cleanTitle } : {}),
      },
    ],
    active: id,
  }
}

/** Update a browser tab's tracked URL and/or page title (returns original reference when unchanged). */
export function setPanelTabBrowserMeta(
  tabs: readonly PanelTabSpec[],
  id: string,
  patch: { url?: string; title?: string }
): PanelTabSpec[] {
  let changed = false
  const next = tabs.map((t) => {
    if (t.id !== id || t.kind !== "browser") return t
    const nextUrl = patch.url !== undefined ? patch.url.trim() || undefined : t.url
    const nextTitle = patch.title !== undefined ? patch.title.trim() || undefined : t.title
    if (nextUrl === t.url && nextTitle === t.title) return t
    changed = true
    return {
      id: t.id,
      kind: "browser" as const,
      ...(nextUrl ? { url: nextUrl } : {}),
      ...(nextTitle ? { title: nextTitle } : {}),
    }
  })
  return changed ? next : (tabs as PanelTabSpec[])
}

/** Open `kind` in a new tab: a singleton view focuses its tab if it is already open; blank, terminal and browser add one. */
export function addPanelTab(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  kind: PanelViewKind,
  newId: () => string
): { tabs: PanelTabSpec[]; active: string } {
  if (SINGLETON_KINDS.has(kind)) {
    const existing = tabs.find((t) => t.kind === kind)
    if (existing) return { tabs: [...tabs], active: existing.id }
  }
  const id = kind === "blank" || kind === "terminal" || kind === "browser" ? newId() : kind
  return { tabs: [...tabs, { id, kind }], active: id }
}

/**
 * Navigate one tab to `kind` (what a new-tab page entry does). A singleton view already open in another tab is
 * focused instead of duplicated, and a terminal keeps the tab's id but drops its old terminal binding.
 */
export function navigatePanelTab(
  tabs: readonly PanelTabSpec[],
  id: string,
  kind: PanelViewKind
): { tabs: PanelTabSpec[]; active: string } {
  if (SINGLETON_KINDS.has(kind)) {
    const existing = tabs.find((t) => t.kind === kind && t.id !== id)
    if (existing) return { tabs: [...tabs], active: existing.id }
  }
  return {
    tabs: tabs.map((t) => (t.id === id ? { id: t.id, kind } : t)),
    active: id,
  }
}

/** Remember (or forget) the device terminal a terminal tab is attached to. */
export function setPanelTabTerminalId(
  tabs: readonly PanelTabSpec[],
  id: string,
  terminalId: string | null
): PanelTabSpec[] {
  return tabs.map((t) => {
    if (t.id !== id) return t
    if (terminalId === null) {
      const { terminalId: _drop, ...rest } = t
      return rest
    }
    return { ...t, terminalId }
  })
}

/**
 * Close one tab; when it was the active one, its neighbour (right, else left) takes over. Closing the last tab
 * leaves the panel empty (`tabs: [], active: null`) so the user sees the empty state and can create a tab on demand.
 */
export function closePanelTab(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  id: string
): { tabs: PanelTabSpec[]; active: string | null } {
  const index = tabs.findIndex((t) => t.id === id)
  if (index < 0) return { tabs: [...tabs], active }
  const rest = tabs.filter((t) => t.id !== id)
  if (rest.length === 0) {
    return { tabs: [], active: null }
  }
  if (active !== id) return { tabs: rest, active }
  const next = rest[Math.min(index, rest.length - 1)]
  return { tabs: rest, active: next?.id ?? null }
}

/** The position of a terminal tab among terminal tabs (1-based), for 终端 / 终端 2 / 终端 3. */
export function terminalTabOrdinal(tabs: readonly PanelTabSpec[], id: string): number {
  return tabs.filter((t) => t.kind === "terminal").findIndex((t) => t.id === id) + 1
}

/** The position of a browser tab among browser tabs (1-based), for 浏览器 / 浏览器 2. */
export function browserTabOrdinal(tabs: readonly PanelTabSpec[], id: string): number {
  return tabs.filter((t) => t.kind === "browser").findIndex((t) => t.id === id) + 1
}

/**
 * Move tab `fromId` before or after `toId`. Returns the original array reference when unchanged.
 */
export function reorderPanelTabs(
  tabs: readonly PanelTabSpec[],
  fromId: string,
  toId: string,
  position: "before" | "after"
): PanelTabSpec[] {
  if (fromId === toId) return tabs as PanelTabSpec[]
  const fromIdx = tabs.findIndex((t) => t.id === fromId)
  const toIdx = tabs.findIndex((t) => t.id === toId)
  if (fromIdx < 0 || toIdx < 0) return tabs as PanelTabSpec[]
  const moved = tabs[fromIdx]!
  const without = tabs.filter((_, idx) => idx !== fromIdx)
  const targetIdx = without.findIndex((t) => t.id === toId)
  if (targetIdx < 0) return tabs as PanelTabSpec[]
  const insertIdx = position === "before" ? targetIdx : targetIdx + 1
  const next = [...without.slice(0, insertIdx), moved, ...without.slice(insertIdx)]
  if (next.length === tabs.length && next.every((t, idx) => t.id === tabs[idx]?.id)) {
    return tabs as PanelTabSpec[]
  }
  return next
}

/**
 * Pick the client-local active tab after the authoritative tab list changes remotely:
 * - If the viewer's current active tab still exists, keep focus strictly unchanged.
 * - If it was closed remotely, move to the nearest surviving neighbour (right, else left).
 */
export function resolveActiveAfterRemoteTabs(
  prevTabs: readonly PanelTabSpec[],
  prevActive: string | null,
  nextTabs: readonly PanelTabSpec[]
): string | null {
  if (nextTabs.length === 0) return null
  if (prevActive && nextTabs.some((t) => t.id === prevActive)) return prevActive
  if (prevActive) {
    const oldIdx = prevTabs.findIndex((t) => t.id === prevActive)
    if (oldIdx >= 0) {
      for (let i = oldIdx + 1; i < prevTabs.length; i++) {
        const candidate = prevTabs[i]!
        if (nextTabs.some((t) => t.id === candidate.id)) return candidate.id
      }
      for (let i = oldIdx - 1; i >= 0; i--) {
        const candidate = prevTabs[i]!
        if (nextTabs.some((t) => t.id === candidate.id)) return candidate.id
      }
    }
  }
  return nextTabs[0]?.id ?? null
}

/** The tabs saved with a conversation on the device as panel tabs (preserves an explicitly empty tab strip). */
export function fromSessionLayout(layout: SessionLayout): PanelTabSpec[] {
  const tabs: PanelTabSpec[] = []
  for (const tab of layout.tabs) {
    if (tab.kind === "file") {
      const repaired = tab.path ? stripWindowsUriLeadingSlash(tab.path) : ""
      if (
        repaired &&
        !tabs.some((t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === canonicalFileTabPathKey(repaired))
      ) {
        tabs.push({ id: tab.id, kind: "file", path: repaired })
      }
      continue
    }
    if (tab.kind === "subagent") {
      if (tab.subagent_id) {
        tabs.push({
          id: tab.id,
          kind: "subagent",
          subagentId: tab.subagent_id,
          ...(tab.title ? { title: tab.title } : {}),
        })
      }
      continue
    }
    if (tab.kind === "browser") {
      const cleanUrl = stripEphemeralPreviewAuth(tab.url)
      const cleanTitle = tab.title?.trim() || undefined
      tabs.push({
        id: tab.id,
        kind: "browser",
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(cleanTitle ? { title: cleanTitle } : {}),
      })
      continue
    }
    if (tab.kind !== "blank" && tab.kind !== "files" && tab.kind !== "diff" && tab.kind !== "terminal") continue
    tabs.push(tab.terminal_id ? { id: tab.id, kind: tab.kind, terminalId: tab.terminal_id } : { id: tab.id, kind: tab.kind })
  }
  return tabs
}

/** Convert one panel tab into the wire `SessionLayoutTab` shape (stripping ephemeral browser auth params). */
export function toSessionLayoutTab(tab: PanelTabSpec): SessionLayoutTab {
  if (tab.kind === "file" && tab.path) {
    return { id: tab.id, kind: "file", path: tab.path }
  }
  if (tab.kind === "subagent" && tab.subagentId) {
    return {
      id: tab.id,
      kind: "subagent",
      subagent_id: tab.subagentId,
      ...(tab.title ? { title: tab.title } : {}),
    }
  }
  if (tab.kind === "browser") {
    const cleanUrl = stripEphemeralPreviewAuth(tab.url)
    const cleanTitle = tab.title?.trim() || undefined
    return {
      id: tab.id,
      kind: "browser",
      ...(cleanUrl ? { url: cleanUrl } : {}),
      ...(cleanTitle ? { title: cleanTitle } : {}),
    }
  }
  if (tab.kind === "terminal" && tab.terminalId) {
    return { id: tab.id, kind: "terminal", terminal_id: tab.terminalId }
  }
  // Local-only kinds never reach the device (`syncedPanelTabs`); should one slip through, the device gets a blank tab.
  return { id: tab.id, kind: tab.kind === "btw" ? "blank" : tab.kind }
}

/**
 * A panel tab set as the cross-device synced layout saved on the device.
 * Only tab reconstruction data and order are synced (local-only `btw` tabs are left out) — active tab focus,
 * panel open/closed state, and panel width remain strictly client-local.
 */
export function toSessionLayout(tabs: readonly PanelTabSpec[]): SessionLayout {
  return {
    tabs: syncedPanelTabs(tabs).map(toSessionLayoutTab),
  }
}

const SESSION_PANEL_CACHE_PREFIX = "aa.conversation.panel.tabs:"

export interface CachedSessionPanel {
  tabs: PanelTabSpec[]
  active: string | null
}

/** Reads the per-session cached side panel tab strip and client-local active focus. */
export function readCachedSessionPanel(sessionKey: string): CachedSessionPanel | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(`${SESSION_PANEL_CACHE_PREFIX}${sessionKey}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { tabs?: unknown; active?: unknown }
    if (!Array.isArray(parsed?.tabs)) return null
    return normalizePanelTabs(parsed.tabs, undefined, parsed.active)
  } catch {
    return null
  }
}

/** Saves a session's side panel tab strip and local active tab focus locally for zero-flash restore. */
export function writeCachedSessionPanel(sessionKey: string, panel: CachedSessionPanel): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(`${SESSION_PANEL_CACHE_PREFIX}${sessionKey}`, JSON.stringify(panel))
  } catch {
    // storage unavailable
  }
}

/**
 * Combines the authoritative synced device `SessionLayout` (all synced tab kinds, including browser)
 * with client-local tabs (side questions' `btw`), client-local focus (`localCached.active`) and transient local file jump lines.
 * Focus never follows `remoteLayout.active` across devices.
 */
export function mergeSessionPanelTabs(
  remoteLayout: SessionLayout | null | undefined,
  localCached: CachedSessionPanel | null
): { tabs: PanelTabSpec[]; active: string | null } {
  if (remoteLayout) {
    const remoteTabs = withLocalOnlyTabs(localCached?.tabs ?? [], fromSessionLayout(remoteLayout))
    const tabs = remoteTabs.map((tab) => {
      if (tab.kind !== "file") return tab
      const prev = localCached?.tabs.find((t) => t.id === tab.id && t.kind === "file")
      if (prev && prev.line !== undefined) {
        return { ...tab, line: prev.line, ...(prev.lineNonce !== undefined ? { lineNonce: prev.lineNonce } : {}) }
      }
      return tab
    })
    const active = resolveActiveAfterRemoteTabs(localCached?.tabs ?? [], localCached?.active ?? null, tabs)
    return { tabs, active }
  }
  if (localCached) {
    return localCached
  }
  return { tabs: [...DEFAULT_PANEL_TABS], active: DEFAULT_PANEL_TABS[0]?.id ?? null }
}
