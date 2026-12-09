// The conversation side panel's tabs: which views are open, in what order, and which one is showing. Users add and
// close tabs the way a browser does ("+" opens a blank tab whose new-tab page lists what can be opened); a terminal
// tab carries the device terminal it is bound to, so the binding can be saved with the conversation on the device.

import type { SessionLayout } from "@/lib/generated/device"
import { canonicalFileTabPathKey, stripWindowsUriLeadingSlash } from "@/lib/workbench/tree"

export type PanelViewKind = "blank" | "files" | "diff" | "terminal" | "file" | "subagent" | "browser"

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
const SINGLETON_KINDS: ReadonlySet<PanelViewKind> = new Set(["files", "diff"])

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
    if (tab.kind !== "blank" && tab.kind !== "files" && tab.kind !== "diff" && tab.kind !== "terminal") continue
    tabs.push(tab.terminal_id ? { id: tab.id, kind: tab.kind, terminalId: tab.terminal_id } : { id: tab.id, kind: tab.kind })
  }
  return tabs
}

/**
 * A panel tab set as the layout saved with the conversation on the device.
 * Desktop-only `"browser"` tabs stay local in client preferences and are excluded from the cross-device contract.
 */
export function toSessionLayout(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  width?: number | null,
  open?: boolean | null
): SessionLayout {
  const synced = tabs.filter((tab) => tab.kind !== "browser")
  const normalizedWidth =
    typeof width === "number" && Number.isFinite(width) && width >= 200 && width <= 2000
      ? Math.round(width)
      : undefined
  return {
    tabs: synced.map((tab) =>
      tab.kind === "file" && tab.path
        ? { id: tab.id, kind: "file" as const, path: tab.path }
        : tab.kind === "subagent" && tab.subagentId
          ? { id: tab.id, kind: "subagent" as const, subagent_id: tab.subagentId, ...(tab.title ? { title: tab.title } : {}) }
          : tab.terminalId && tab.kind === "terminal"
            ? { id: tab.id, kind: "terminal" as const, terminal_id: tab.terminalId }
            : { id: tab.id, kind: tab.kind as "blank" | "files" | "diff" | "terminal" }
    ),
    active: active && synced.some((t) => t.id === active) ? active : (synced[0]?.id ?? null),
    ...(typeof open === "boolean" ? { open } : {}),
    ...(normalizedWidth !== undefined ? { width: normalizedWidth } : {}),
  }
}

const SESSION_PANEL_CACHE_PREFIX = "aa.conversation.panel.tabs:"

export interface CachedSessionPanel {
  tabs: PanelTabSpec[]
  active: string | null
}

/** Reads the per-session cached side panel tab strip (including local-only Desktop browser tabs). */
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

/** Saves a session's side panel tab strip locally for instant zero-flash restore across route switches. */
export function writeCachedSessionPanel(sessionKey: string, panel: CachedSessionPanel): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(`${SESSION_PANEL_CACHE_PREFIX}${sessionKey}`, JSON.stringify(panel))
  } catch {
    // storage unavailable
  }
}

/**
 * Merges the authoritative device `SessionLayout` with any Desktop-only local `browser` tabs cached for the same session.
 */
export function mergeSessionPanelTabs(
  remoteLayout: SessionLayout | null | undefined,
  localCached: CachedSessionPanel | null
): { tabs: PanelTabSpec[]; active: string | null } {
  if (remoteLayout) {
    const remoteTabs = fromSessionLayout(remoteLayout)
    const localBrowsers = (localCached?.tabs ?? []).filter(
      (t) => t.kind === "browser" && !remoteTabs.some((r) => r.id === t.id)
    )
    const tabs = [...remoteTabs, ...localBrowsers]
    const preferredActive =
      localCached?.active && localBrowsers.some((b) => b.id === localCached.active)
        ? localCached.active
        : (remoteLayout.active ?? null)
    const active = preferredActive && tabs.some((t) => t.id === preferredActive) ? preferredActive : (tabs[0]?.id ?? null)
    return { tabs, active }
  }
  if (localCached) {
    return localCached
  }
  return { tabs: [...DEFAULT_PANEL_TABS], active: DEFAULT_PANEL_TABS[0]?.id ?? null }
}
