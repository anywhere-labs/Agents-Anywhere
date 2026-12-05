// The conversation side panel's tabs: which views are open, in what order, and which one is showing. Users add and
// close tabs the way a browser does ("+" opens a blank tab whose new-tab page lists what can be opened); a terminal
// tab carries the device terminal it is bound to, so the binding can be saved with the conversation on the device.

import type { SessionLayout } from "@/lib/generated/device"

export type PanelViewKind = "blank" | "files" | "diff" | "terminal" | "file"

/** What a blank tab's new-tab page offers, in the order it lists them (plus the terminal). */
export const PANEL_VIEW_KINDS: readonly PanelViewKind[] = ["files", "diff", "terminal"]

export interface PanelTabSpec {
  id: string
  kind: PanelViewKind
  /** The device terminal a terminal tab is attached to (once it has been created). */
  terminalId?: string
  /** The file a file tab shows. */
  path?: string
}

/** Kinds that are open at most once; blank tabs and terminals may be opened again and again. */
const SINGLETON_KINDS: ReadonlySet<PanelViewKind> = new Set(["files", "diff"])

export const DEFAULT_PANEL_TABS: readonly PanelTabSpec[] = [{ id: "blank:home", kind: "blank" }]

export function isPanelViewKind(value: unknown): value is PanelViewKind {
  return (
    typeof value === "string" &&
    (value === "blank" || value === "file" || (PANEL_VIEW_KINDS as readonly string[]).includes(value))
  )
}

/** `"plan"` and `"overview"` were earlier tab ids; both land on the blank tab, which now holds that content. */
function migrateLegacyKind(value: unknown): PanelViewKind | null {
  if (value === "plan" || value === "overview") return "blank"
  return isPanelViewKind(value) ? value : null
}

function parseTab(raw: unknown): PanelTabSpec | null {
  if (!raw || typeof raw !== "object") return null
  const { id, kind, terminalId, path } = raw as { id?: unknown; kind?: unknown; terminalId?: unknown; path?: unknown }
  if (typeof id !== "string" || id === "" || !isPanelViewKind(kind)) return null
  if (kind === "file") {
    return typeof path === "string" && path !== "" ? { id, kind, path } : null
  }
  return typeof terminalId === "string" && terminalId !== "" ? { id, kind, terminalId } : { id, kind }
}

/**
 * The stored tab set (or a legacy single `tab` id) as tabs plus the active tab. Tabs of unknown shape are dropped,
 * duplicate ids and a second singleton tab of the same kind are skipped, and nothing usable falls back to a blank tab.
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
      tabs.push(tab)
    }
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

/** Open a file in a new tab, or focus the tab already showing it. */
export function addFileTab(
  tabs: readonly PanelTabSpec[],
  active: string | null,
  path: string,
  newId: () => string
): { tabs: PanelTabSpec[]; active: string } {
  const existing = tabs.find((t) => t.kind === "file" && t.path === path)
  if (existing) return { tabs: [...tabs], active: existing.id }
  const id = newId()
  return { tabs: [...tabs, { id, kind: "file", path }], active: id }
}

/** Open `kind` in a new tab: a singleton view focuses its tab if it is already open; blank and terminal add one. */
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
  const id = kind === "blank" || kind === "terminal" ? newId() : kind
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
 * Close one tab; when it was the active one, its neighbour (right, else left) takes over. The panel always keeps a
 * tab: closing the last one leaves a fresh blank tab in its place.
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
    const blank: PanelTabSpec = { id: `blank:${Date.now().toString(36)}`, kind: 'blank' }
    return { tabs: [blank], active: blank.id }
  }
  if (active !== id) return { tabs: rest, active }
  const next = rest[Math.min(index, rest.length - 1)]
  return { tabs: rest, active: next?.id ?? null }
}

/** The position of a terminal tab among terminal tabs (1-based), for 终端 / 终端 2 / 终端 3. */
export function terminalTabOrdinal(tabs: readonly PanelTabSpec[], id: string): number {
  return tabs.filter((t) => t.kind === "terminal").findIndex((t) => t.id === id) + 1
}

/** The tabs saved with a conversation on the device as panel tabs. */
export function fromSessionLayout(layout: SessionLayout): PanelTabSpec[] {
  const tabs: PanelTabSpec[] = []
  for (const tab of layout.tabs) {
    if (tab.kind === "file") {
      if (tab.path) tabs.push({ id: tab.id, kind: "file", path: tab.path })
      continue
    }
    if (tab.kind !== "blank" && tab.kind !== "files" && tab.kind !== "diff" && tab.kind !== "terminal") continue
    tabs.push(tab.terminal_id ? { id: tab.id, kind: tab.kind, terminalId: tab.terminal_id } : { id: tab.id, kind: tab.kind })
  }
  // The panel always shows a tab: a conversation saved without one opens on a new blank tab.
  return tabs.length > 0 ? tabs : [...DEFAULT_PANEL_TABS]
}

/** A panel tab set as the layout saved with the conversation. */
export function toSessionLayout(tabs: readonly PanelTabSpec[], active: string | null): SessionLayout {
  return {
    tabs: tabs.map((tab) =>
      tab.kind === "file" && tab.path
        ? { id: tab.id, kind: tab.kind, path: tab.path }
        : tab.terminalId && tab.kind === "terminal"
          ? { id: tab.id, kind: tab.kind, terminal_id: tab.terminalId }
          : { id: tab.id, kind: tab.kind }
    ),
    active: active && tabs.some((tab) => tab.id === active) ? active : (tabs[0]?.id ?? null),
  }
}
