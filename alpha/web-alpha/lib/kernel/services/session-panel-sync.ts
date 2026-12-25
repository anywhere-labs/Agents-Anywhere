/**
 * React-free bidirectional `aa/layout` panel-tab sync controller bound to a per-session Cordis
 * child Fiber. Disposing the Fiber atomically cancels all 150ms debounced `browserMeta` timers and
 * ignores any late in-flight tab RPC responses without manual `activeSessionRef` bookkeeping.
 */

import type { SessionLayout, WorkbenchSessionMeta } from "@/lib/generated/device"
import type { ObservableStore } from "@/lib/kernel/store"
import {
  closePanelTab,
  fromSessionLayout,
  mergeSessionPanelTabs,
  readCachedSessionPanel,
  resolveActiveAfterRemoteTabs,
  setPanelTabBrowserMeta,
  setPanelTabTerminalId,
  writeCachedSessionPanel,
  type PanelTabSpec,
} from "@/lib/workbench/panel-tabs"
import { stripEphemeralPreviewAuth } from "@/lib/workbench/side-browser-url"
import { createSessionPanelOpeners } from "./session-panel-openers"
import type {
  SessionPanelSyncApi,
  SessionPanelSyncState,
  SessionRuntimePorts,
  SessionRuntimeSnapshot,
} from "./session-runtime-types"

const DEFAULT_BROWSER_META_DEBOUNCE_MS = 150

export function seedInitialSessionPanel(
  scopeKey: string,
  initialRemoteLayout: SessionLayout | null,
): SessionPanelSyncState {
  const cached = readCachedSessionPanel(scopeKey)
  const merged = mergeSessionPanelTabs(initialRemoteLayout, cached)
  const activeId =
    merged.active && merged.tabs.some((tab) => tab.id === merged.active)
      ? merged.active
      : (merged.tabs[0]?.id ?? null)
  return { tabs: merged.tabs, activeId }
}

export function createSessionPanelSync(
  signal: AbortSignal,
  config: {
    readonly scopeKey: string
    readonly deviceId: string
    readonly sessionId: string
    readonly initialPanel: SessionPanelSyncState
    readonly initialRemoteLayout: SessionLayout | null
    readonly store: ObservableStore<SessionRuntimeSnapshot>
    readonly ports: SessionRuntimePorts
  },
): { readonly api: SessionPanelSyncApi; readonly dispose: () => void } {
  const { scopeKey, deviceId, sessionId, store, ports } = config
  const debounceMs = ports.timings?.browserMetaDebounceMs ?? DEFAULT_BROWSER_META_DEBOUNCE_MS

  let tabs: PanelTabSpec[] = [...config.initialPanel.tabs]
  let activeId: string | null = config.initialPanel.activeId
  let latestRemoteLayout: SessionLayout | null = config.initialRemoteLayout
  let canSync = false
  let pendingTabOps = 0
  let appliedRev = -1
  let lastLayoutSig = ""
  const browserMetaTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const cancelPendingBrowserMeta = (tabId: string) => {
    const timer = browserMetaTimers.get(tabId)
    if (timer !== undefined) {
      clearTimeout(timer)
      browserMetaTimers.delete(tabId)
    }
  }

  const clearAllTimers = () => {
    for (const timer of browserMetaTimers.values()) clearTimeout(timer)
    browserMetaTimers.clear()
  }

  const commit = (nextTabs: PanelTabSpec[], nextActive: string | null) => {
    if (signal.aborted) return
    const resolvedActive =
      nextActive && nextTabs.some((t) => t.id === nextActive) ? nextActive : (nextTabs[0]?.id ?? null)
    tabs = nextTabs
    activeId = resolvedActive
    store.patch({ panel: { tabs: nextTabs, activeId: resolvedActive } })
    writeCachedSessionPanel(scopeKey, { tabs: nextTabs, active: resolvedActive })
  }

  const applyAuthoritativeLayout: SessionPanelSyncApi["applyAuthoritativeLayout"] = (
    nextLayout,
    opts,
  ) => {
    if (signal.aborted) return
    latestRemoteLayout = nextLayout
    if (!opts?.force) {
      const sig = JSON.stringify(nextLayout)
      if (sig === lastLayoutSig) return
      lastLayoutSig = sig
    }
    const nextRev = typeof nextLayout.revision === "number" ? nextLayout.revision : -1
    if (!opts?.force) {
      if (pendingTabOps > 0) return
      if (nextRev >= 0 && nextRev < appliedRev) return
    }
    if (nextRev >= 0) appliedRev = Math.max(appliedRev, nextRev)

    const prevTabs = tabs
    const prevActive = activeId
    const remoteTabs = fromSessionLayout(nextLayout).map((tab) => {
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
    const preferred = opts?.preferredActive?.(remoteTabs) ?? null
    const nextActive =
      preferred && remoteTabs.some((t) => t.id === preferred)
        ? preferred
        : resolveActiveAfterRemoteTabs(prevTabs, prevActive, remoteTabs)

    const nextIds = new Set(remoteTabs.map((t) => t.id))
    for (const oldTab of prevTabs) {
      if (oldTab.kind === "browser" && !nextIds.has(oldTab.id)) {
        ports.closeBrowserView(oldTab.id)
      }
    }
    commit(remoteTabs, nextActive)
  }

  const runTabMutation = (
    optimistic: { tabs: PanelTabSpec[]; active: string | null; open?: boolean },
    rpc: () => Promise<WorkbenchSessionMeta>,
    opts?: { preferredActiveOnResolve?: (remoteTabs: PanelTabSpec[]) => string | null },
  ) => {
    if (signal.aborted) return
    commit(optimistic.tabs, optimistic.active)
    if (optimistic.open !== undefined) ports.onPanelOpenRequested?.(optimistic.open)
    if (!canSync) return

    pendingTabOps += 1
    void rpc()
      .then((meta) => {
        pendingTabOps = Math.max(0, pendingTabOps - 1)
        if (signal.aborted) return
        if (meta?.layout) {
          applyAuthoritativeLayout(meta.layout, {
            force: pendingTabOps === 0,
            preferredActive: opts?.preferredActiveOnResolve,
          })
        }
        if (pendingTabOps === 0 && latestRemoteLayout) {
          const latestRev = latestRemoteLayout.revision ?? -1
          if (latestRev > appliedRev) applyAuthoritativeLayout(latestRemoteLayout)
        }
      })
      .catch(() => {
        pendingTabOps = Math.max(0, pendingTabOps - 1)
        if (signal.aborted) return
        if (pendingTabOps === 0 && latestRemoteLayout) {
          applyAuthoritativeLayout(latestRemoteLayout, { force: true })
        }
      })
  }

  const setLocalFocus: SessionPanelSyncApi["setLocalFocus"] = (nextActive, opts) => {
    if (signal.aborted) return
    commit(opts?.tabs ?? tabs, nextActive)
    if (opts?.open !== undefined) ports.onPanelOpenRequested?.(opts.open)
  }

  const openers = createSessionPanelOpeners({
    deviceId,
    sessionId,
    signal,
    ports,
    getTabs: () => tabs,
    getActiveId: () => activeId,
    setLocalFocus,
    runTabMutation,
  })

  const api: SessionPanelSyncApi = {
    ...openers,
    syncCanSync(nextCanSync) {
      canSync = nextCanSync
    },
    applyAuthoritativeLayout,
    setLocalFocus,

    closeTab(id) {
      if (signal.aborted) return
      cancelPendingBrowserMeta(id)
      const tab = tabs.find((t) => t.id === id)
      const next = closePanelTab(tabs, activeId, id)
      runTabMutation(next, () => ports.closeSessionTabs([id], { fallbackTabs: next.tabs }))
      if (tab?.kind === "terminal" && tab.terminalId && canSync) {
        void ports.closeTerminal(tab.terminalId).catch(() => undefined)
      }
      if (tab?.kind === "browser") ports.closeBrowserView(tab.id)
    },

    closeTabs(ids) {
      if (signal.aborted) return
      const idSet = new Set(ids)
      if (idSet.size === 0) return
      for (const id of idSet) cancelPendingBrowserMeta(id)
      const removed = tabs.filter((t) => idSet.has(t.id))
      const remaining = tabs.filter((t) => !idSet.has(t.id))
      const nextActive = resolveActiveAfterRemoteTabs(tabs, activeId, remaining)
      runTabMutation({ tabs: remaining, active: nextActive }, () =>
        ports.closeSessionTabs([...idSet], { fallbackTabs: remaining }),
      )
      for (const tab of removed) {
        if (tab.kind === "terminal" && tab.terminalId && canSync) {
          void ports.closeTerminal(tab.terminalId).catch(() => undefined)
        }
        if (tab.kind === "browser") ports.closeBrowserView(tab.id)
      }
    },

    reorderTabs(orderedIds) {
      if (signal.aborted) return
      const byId = new Map(tabs.map((t) => [t.id, t]))
      const reordered: PanelTabSpec[] = []
      const seen = new Set<string>()
      for (const id of orderedIds) {
        if (seen.has(id)) continue
        const tab = byId.get(id)
        if (!tab) continue
        seen.add(id)
        reordered.push(tab)
      }
      for (const tab of tabs) {
        if (!seen.has(tab.id)) reordered.push(tab)
      }
      if (reordered.length === tabs.length && reordered.every((t, i) => t.id === tabs[i]?.id)) return
      runTabMutation({ tabs: reordered, active: activeId }, () =>
        ports.reorderSessionTabs(
          reordered.map((t) => t.id),
          { fallbackTabs: reordered },
        ),
      )
    },

    setBrowserMeta(tabId, patch) {
      if (signal.aborted) return
      const existing = tabs.find((t) => t.id === tabId && t.kind === "browser")
      if (!existing) return
      const nextUrl = patch.url !== undefined ? stripEphemeralPreviewAuth(patch.url) : existing.url
      const nextTitle = patch.title !== undefined ? patch.title.trim() || undefined : existing.title
      if (nextUrl === existing.url && nextTitle === existing.title) return

      const nextTabs = setPanelTabBrowserMeta(tabs, tabId, {
        ...(patch.url !== undefined ? { url: nextUrl ?? "" } : {}),
        ...(patch.title !== undefined ? { title: nextTitle ?? "" } : {}),
      })
      if (nextTabs === tabs) return
      commit(nextTabs, activeId)
      if (!canSync) return

      cancelPendingBrowserMeta(tabId)
      const timer = setTimeout(() => {
        browserMetaTimers.delete(tabId)
        if (signal.aborted) return
        const latestTab = tabs.find((t) => t.id === tabId && t.kind === "browser")
        if (!latestTab) return
        const wirePatch = {
          url: stripEphemeralPreviewAuth(latestTab.url) ?? null,
          title: latestTab.title?.trim() || null,
        }
        pendingTabOps += 1
        void ports
          .updateSessionTab(tabId, wirePatch, { fallbackTabs: tabs })
          .then((meta) => {
            pendingTabOps = Math.max(0, pendingTabOps - 1)
            if (signal.aborted) return
            if (meta?.layout && pendingTabOps === 0) {
              applyAuthoritativeLayout(meta.layout, { force: true })
            }
          })
          .catch(() => {
            pendingTabOps = Math.max(0, pendingTabOps - 1)
          })
      }, debounceMs)
      browserMetaTimers.set(tabId, timer)
    },

    setTerminalId(tabId, terminalId) {
      if (signal.aborted) return
      if (terminalId === (tabs.find((t) => t.id === tabId)?.terminalId ?? null)) return
      const nextTabs = setPanelTabTerminalId(tabs, tabId, terminalId)
      runTabMutation({ tabs: nextTabs, active: activeId }, () =>
        ports.updateSessionTab(tabId, { terminal_id: terminalId }, { fallbackTabs: nextTabs }),
      )
    },
  }

  return { api, dispose: clearAllTimers }
}
