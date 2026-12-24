/**
 * Pure helper functions for session side-panel tab layout, ordering, and browser metadata normalization.
 */
import type { PanelTabSpec } from "@/components/conversation/side-panel"
import type { PanelWidthSpec } from "@/hooks/use-panel-width"
import { stripEphemeralPreviewAuth } from "@/lib/workbench/side-browser-url"

import {
  PANEL_WIDTH_INITIAL,
  PANEL_WIDTH_KEY_PREFIX,
  PANEL_WIDTH_MAX_FLOOR,
  PANEL_WIDTH_MIN,
} from "./types"

/** Build the persisted width specification for a session's resizable side panel. */
export function createSessionPanelWidthSpec(panelSessionKey: string): PanelWidthSpec {
  return {
    key: `${PANEL_WIDTH_KEY_PREFIX}:${panelSessionKey}`,
    initial: PANEL_WIDTH_INITIAL,
    min: PANEL_WIDTH_MIN,
    max: () =>
      Math.max(
        PANEL_WIDTH_MAX_FLOOR,
        typeof window !== "undefined" ? Math.round(window.innerWidth * 0.7) : PANEL_WIDTH_MAX_FLOOR
      ),
  }
}

/**
 * Reorder `currentTabs` to follow `orderedIds`, appending any unreferenced existing tabs in
 * their original order. Returns `null` when the resulting order is unchanged.
 */
export function reorderSessionPanelTabs(
  currentTabs: readonly PanelTabSpec[],
  orderedIds: readonly string[]
): PanelTabSpec[] | null {
  const byId = new Map(currentTabs.map((t) => [t.id, t]))
  const reordered: PanelTabSpec[] = []
  const seen = new Set<string>()
  for (const id of orderedIds) {
    if (seen.has(id)) continue
    const tab = byId.get(id)
    if (!tab) continue
    seen.add(id)
    reordered.push(tab)
  }
  for (const tab of currentTabs) {
    if (!seen.has(tab.id)) reordered.push(tab)
  }
  if (reordered.length === currentTabs.length && reordered.every((t, i) => t.id === currentTabs[i]?.id)) {
    return null
  }
  return reordered
}

/**
 * Preserve client-local file jump line numbers (`line`, `lineNonce`) when hydrating
 * authoritative remote panel tabs over existing local tabs.
 */
export function preserveLocalFileTabLines(
  remoteTabs: readonly PanelTabSpec[],
  prevTabs: readonly PanelTabSpec[]
): PanelTabSpec[] {
  return remoteTabs.map((tab) => {
    if (tab.kind !== "file") return tab
    const prev = prevTabs.find((t) => t.id === tab.id && t.kind === "file")
    if (prev && prev.line !== undefined) {
      return {
        ...tab,
        line: prev.line,
        ...(prev.lineNonce !== undefined ? { lineNonce: prev.lineNonce } : {}),
      }
    }
    return tab
  })
}

/**
 * Normalize an incoming browser-tab URL/title patch, stripping ephemeral preview auth tokens.
 * Returns `null` when no effective metadata change occurred.
 */
export function normalizeBrowserTabPatch(
  existing: Pick<PanelTabSpec, "url" | "title">,
  patch: { url?: string; title?: string }
): { url?: string; title?: string } | null {
  const nextUrl = patch.url !== undefined ? stripEphemeralPreviewAuth(patch.url) : existing.url
  const nextTitle = patch.title !== undefined ? patch.title.trim() || undefined : existing.title
  if (nextUrl === existing.url && nextTitle === existing.title) return null
  return {
    ...(patch.url !== undefined ? { url: nextUrl ?? "" } : {}),
    ...(patch.title !== undefined ? { title: nextTitle ?? "" } : {}),
  }
}
