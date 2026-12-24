"use client"

/**
 * Side-panel layout, dock sizing, and cross-device authoritative `aa/layout` tab sync hook
 * for `SessionWorkspacePage`.
 * Tab definitions & order sync via atomic device RPCs, while active tab focus, open/closed
 * state, and panel width remain strictly client-local.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { PanelTabSpec, PanelViewKind } from "@/components/conversation/side-panel"
import { useElementWidth } from "@/hooks/use-element-width"
import { usePanelOpen } from "@/hooks/use-panel-open"
import type { PanelWidthSpec } from "@/hooks/use-panel-width"
import { randomUuid } from "@/lib/crypto/webcrypto"
import type { SessionLayout, WorkbenchSessionMeta } from "@/lib/generated/device"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { getDesktopBridge } from "@/lib/platform/desktop"
import type { TunnelDevice } from "@/lib/workbench/device-info"
import {
  addBrowserTab,
  addFileTab,
  addPanelTab,
  addSubagentTab,
  closePanelTab,
  fromSessionLayout,
  mergeSessionPanelTabs,
  navigatePanelTab,
  readCachedSessionPanel,
  resolveActiveAfterRemoteTabs,
  setPanelTabBrowserMeta,
  setPanelTabTerminalId,
  toSessionLayoutTab,
  writeCachedSessionPanel,
} from "@/lib/workbench/panel-tabs"
import { pushRecentFile } from "@/lib/workbench/recent-files"
import { stripEphemeralPreviewAuth } from "@/lib/workbench/side-browser-url"
import { canonicalFileTabPathKey, resolveDevicePath } from "@/lib/workbench/tree"

import {
  createSessionPanelWidthSpec,
  normalizeBrowserTabPatch,
  preserveLocalFileTabLines,
  reorderSessionPanelTabs,
} from "./side-panel-helpers"
import { MIN_THREAD, PANEL_OPEN_KEY_PREFIX, PANEL_WIDTH_MIN } from "./types"

/** A fresh panel tab id: blank tabs and terminal tabs may be opened again and again. */
const newPanelTabId = () => `tab:${randomUuid()}`

export interface UseSessionSidePanelParams {
  deviceId: string
  sessionId: string
  cwd?: string
  offline: boolean
  isMobile: boolean
  remoteLayout: SessionLayout | null
  tunnelManager: DeviceTunnelManager | null
  tunnelDevice: TunnelDevice | null
}

export interface UseSessionSidePanelResult {
  rowRef: React.RefCallback<HTMLDivElement>
  rowWidth: number
  panelDocked: boolean
  panelCap: number
  panelWidthSpec: PanelWidthSpec
  panelOpen: boolean
  panelBindings: {
    tabs: PanelTabSpec[]
    activeId: string | null
    onActivate: (id: string) => void
    onCloseTab: (id: string) => void
    onCloseTabs: (ids: readonly string[]) => void
    onReorderTabs: (orderedIds: readonly string[]) => void
    onNewTab: () => void
    onOpenView: (kind: PanelViewKind) => void
    onOpenPath: (path: string, line?: number) => void
    onOpenSubagent: (subagentId: string, title?: string) => void
    onOpenBrowserUrl: (url: string) => void
    onBrowserMeta: (tabId: string, patch: { url?: string; title?: string }) => void
    onTerminal: (tabId: string, terminalId: string | null) => void
    onClose: () => void
  }
  setPanel: (open: boolean) => void
  handleTogglePanel: () => void
  openBrowserUrlInPanel: (url: string) => void
  openPathInPanel: (path: string, line?: number) => void
  openSubagentInPanel: (subagentId: string, title?: string) => void
}

export function useSessionSidePanel({
  deviceId,
  sessionId,
  cwd,
  offline,
  isMobile,
  remoteLayout,
  tunnelManager,
  tunnelDevice,
}: UseSessionSidePanelParams): UseSessionSidePanelResult {
  // The room the conversation has (the sidebar and Orches take theirs): the panel docks while the thread keeps
  // MIN_THREAD beside it, and lies over the thread when it would not.
  const [rowRef, rowWidth] = useElementWidth<HTMLDivElement>()
  const panelDocked = rowWidth - MIN_THREAD >= PANEL_WIDTH_MIN
  const panelCap = panelDocked ? rowWidth - MIN_THREAD : Math.round(rowWidth * 0.88)

  const [sheetOpen, setSheetOpen] = useState(false)
  const panelSessionKey = `${deviceId}:${sessionId}`
  const panelOpenKey = `${PANEL_OPEN_KEY_PREFIX}:${panelSessionKey}`
  const panelWidthSpec = useMemo(() => createSessionPanelWidthSpec(panelSessionKey), [panelSessionKey])
  const [desktopPanelOpen, setDesktopPanelOpen] = usePanelOpen(panelOpenKey)
  const panelOpen = isMobile ? sheetOpen : desktopPanelOpen
  const cachedPanel = useMemo(() => readCachedSessionPanel(panelSessionKey), [panelSessionKey])
  const initialMergedPanel = useMemo(
    () => mergeSessionPanelTabs(remoteLayout, cachedPanel),
    // Seed initial render for a session before live state updates take over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [panelSessionKey]
  )
  const [panelState, setPanelState] = useState<{
    key: string
    tabs: PanelTabSpec[]
    active: string | null
  } | null>(null)
  const currentPanel = panelState?.key === panelSessionKey ? panelState : { key: panelSessionKey, ...initialMergedPanel }
  const panelTabs = currentPanel.tabs
  const panelActiveId =
    currentPanel.active && panelTabs.some((tab) => tab.id === currentPanel.active)
      ? currentPanel.active
      : (panelTabs[0]?.id ?? null)

  const panelTabsRef = useRef<PanelTabSpec[]>(panelTabs)
  const panelActiveRef = useRef<string | null>(panelActiveId)
  const latestRemoteLayoutRef = useRef<SessionLayout | null>(remoteLayout)
  const pendingTabOpsRef = useRef(0)
  const appliedRevRef = useRef<{ key: string; revision: number }>({ key: "", revision: -1 })
  const browserMetaTimersRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    panelTabsRef.current = panelTabs
    panelActiveRef.current = panelActiveId
  }, [panelActiveId, panelTabs])

  useEffect(() => {
    latestRemoteLayoutRef.current = remoteLayout
  }, [remoteLayout])

  // Clear pending browser-meta debounce timers & reset revision watermark on session switch / unmount.
  useEffect(() => {
    pendingTabOpsRef.current = 0
    appliedRevRef.current = { key: panelSessionKey, revision: -1 }
    const timers = browserMetaTimersRef.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [panelSessionKey])

  const setPanelOpenLocal = useCallback(
    (open: boolean) => {
      if (!open) {
        void getDesktopBridge()?.browser?.hideAll()
      }
      if (isMobile) {
        setSheetOpen(open)
      } else {
        setDesktopPanelOpen(open)
      }
    },
    [isMobile, setDesktopPanelOpen]
  )

  const applyAuthoritativeLayout = useCallback(
    (
      nextLayout: SessionLayout,
      opts?: { force?: boolean; preferredActive?: (remoteTabs: PanelTabSpec[]) => string | null }
    ) => {
      const nextRev = typeof nextLayout.revision === "number" ? nextLayout.revision : -1
      if (!opts?.force) {
        if (pendingTabOpsRef.current > 0) return
        if (
          nextRev >= 0 &&
          appliedRevRef.current.key === panelSessionKey &&
          nextRev < appliedRevRef.current.revision
        ) {
          return
        }
      }
      if (nextRev >= 0) {
        const currentRev = appliedRevRef.current.key === panelSessionKey ? appliedRevRef.current.revision : -1
        appliedRevRef.current = { key: panelSessionKey, revision: Math.max(currentRev, nextRev) }
      }
      const prevTabs = panelTabsRef.current
      const prevActive = panelActiveRef.current
      const remoteTabs = preserveLocalFileTabLines(fromSessionLayout(nextLayout), prevTabs)
      const preferred = opts?.preferredActive?.(remoteTabs) ?? null
      const nextActive =
        preferred && remoteTabs.some((t) => t.id === preferred)
          ? preferred
          : resolveActiveAfterRemoteTabs(prevTabs, prevActive, remoteTabs)

      // Destroy native Desktop WebContentsViews for any browser tab closed by another client.
      const nextIds = new Set(remoteTabs.map((t) => t.id))
      for (const oldTab of prevTabs) {
        if (oldTab.kind === "browser" && !nextIds.has(oldTab.id)) {
          void getDesktopBridge()?.browser?.close(oldTab.id)
        }
      }

      panelTabsRef.current = remoteTabs
      panelActiveRef.current = nextActive
      setPanelState({ key: panelSessionKey, tabs: remoteTabs, active: nextActive })
      writeCachedSessionPanel(panelSessionKey, { tabs: remoteTabs, active: nextActive })
    },
    [panelSessionKey]
  )

  // Live sync whenever the device broadcasts a new `aa/layout` via `watchSession` (`snapshot` / `session_upsert`).
  const remoteLayoutSignature = useMemo(() => (remoteLayout ? JSON.stringify(remoteLayout) : ""), [remoteLayout])
  useEffect(() => {
    if (!remoteLayout) return
    applyAuthoritativeLayout(remoteLayout)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyAuthoritativeLayout, panelSessionKey, remoteLayoutSignature])

  const setLocalPanelFocus = useCallback(
    (nextActive: string | null, opts?: { open?: boolean; tabs?: PanelTabSpec[] }) => {
      const tabs = opts?.tabs ?? panelTabsRef.current
      const resolvedActive =
        nextActive && tabs.some((tab) => tab.id === nextActive) ? nextActive : (tabs[0]?.id ?? null)
      panelTabsRef.current = tabs
      panelActiveRef.current = resolvedActive
      setPanelState({ key: panelSessionKey, tabs, active: resolvedActive })
      writeCachedSessionPanel(panelSessionKey, { tabs, active: resolvedActive })
      if (opts?.open !== undefined) {
        setPanelOpenLocal(opts.open)
      }
    },
    [panelSessionKey, setPanelOpenLocal]
  )

  const runTabMutation = useCallback(
    (
      optimistic: { tabs: PanelTabSpec[]; active: string | null; open?: boolean },
      rpc: () => Promise<WorkbenchSessionMeta>,
      opts?: { preferredActiveOnResolve?: (remoteTabs: PanelTabSpec[]) => string | null }
    ) => {
      const tabs = optimistic.tabs
      const active =
        optimistic.active && tabs.some((tab) => tab.id === optimistic.active)
          ? optimistic.active
          : (tabs[0]?.id ?? null)
      panelTabsRef.current = tabs
      panelActiveRef.current = active
      setPanelState({ key: panelSessionKey, tabs, active })
      writeCachedSessionPanel(panelSessionKey, { tabs, active })
      if (optimistic.open !== undefined) {
        setPanelOpenLocal(optimistic.open)
      }
      if (!tunnelManager || !tunnelDevice || offline) return

      const capturedKey = panelSessionKey
      pendingTabOpsRef.current += 1
      void rpc()
        .then((meta) => {
          pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
          if (capturedKey !== panelSessionKey) return
          if (meta?.layout) {
            applyAuthoritativeLayout(meta.layout, {
              force: pendingTabOpsRef.current === 0,
              preferredActive: opts?.preferredActiveOnResolve,
            })
          }
          if (pendingTabOpsRef.current === 0 && latestRemoteLayoutRef.current) {
            const latestRev = latestRemoteLayoutRef.current.revision ?? -1
            const appliedRev = appliedRevRef.current.key === panelSessionKey ? appliedRevRef.current.revision : -1
            if (latestRev > appliedRev) {
              applyAuthoritativeLayout(latestRemoteLayoutRef.current)
            }
          }
        })
        .catch(() => {
          pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
          if (capturedKey !== panelSessionKey) return
          if (pendingTabOpsRef.current === 0 && latestRemoteLayoutRef.current) {
            applyAuthoritativeLayout(latestRemoteLayoutRef.current, { force: true })
          }
        })
    },
    [applyAuthoritativeLayout, offline, panelSessionKey, setPanelOpenLocal, tunnelDevice, tunnelManager]
  )

  const openPanelView = useCallback(
    (kind: PanelViewKind) => {
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      if (kind === "files" || kind === "diff") {
        const existing = currentTabs.find((t) => t.kind === kind)
        if (existing) {
          setLocalPanelFocus(existing.id)
          return
        }
      }
      const active = currentTabs.find((tab) => tab.id === currentActive)
      const replacingBlank = active && active.kind === "blank"
      const next = replacingBlank
        ? navigatePanelTab(currentTabs, active.id, kind)
        : addPanelTab(currentTabs, currentActive, kind, newPanelTabId)
      const targetTab = next.tabs.find((t) => t.id === next.active)
      if (!targetTab) return
      runTabMutation(
        { tabs: next.tabs, active: next.active },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(targetTab), {
            ...(replacingBlank ? { replaceTabId: active.id } : {}),
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find((t) => t.id === targetTab.id || (kind === "files" || kind === "diff" ? t.kind === kind : false))?.id ??
            null,
        }
      )
    },
    [runTabMutation, sessionId, setLocalPanelFocus, tunnelDevice, tunnelManager]
  )

  const addBlankPanelTab = useCallback(() => {
    const next = addPanelTab(panelTabsRef.current, panelActiveRef.current, "blank", newPanelTabId)
    const created = next.tabs.find((t) => t.id === next.active)
    if (!created) return
    runTabMutation(
      { tabs: next.tabs, active: next.active },
      () =>
        tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
          fallbackTabs: next.tabs,
        }),
      { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null }
    )
  }, [runTabMutation, sessionId, tunnelDevice, tunnelManager])

  const cancelPendingBrowserMeta = useCallback((tabId: string) => {
    const timer = browserMetaTimersRef.current.get(tabId)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      browserMetaTimersRef.current.delete(tabId)
    }
  }, [])

  const cleanupRemovedTabs = useCallback(
    (removed: readonly PanelTabSpec[]) => {
      for (const tab of removed) {
        if (tab.kind === "terminal" && tab.terminalId && tunnelManager && tunnelDevice) {
          void tunnelManager.closeTerminal(tunnelDevice, tab.terminalId).catch(() => undefined)
        }
        if (tab.kind === "browser") {
          void getDesktopBridge()?.browser?.close(tab.id)
        }
      }
    },
    [tunnelDevice, tunnelManager]
  )

  const closePanelTabFor = useCallback(
    (id: string) => {
      cancelPendingBrowserMeta(id)
      const currentTabs = panelTabsRef.current
      const tab = currentTabs.find((t) => t.id === id)
      const next = closePanelTab(currentTabs, panelActiveRef.current, id)
      runTabMutation(
        next,
        () => tunnelManager!.closeSessionTabs(tunnelDevice!, sessionId, [id], { fallbackTabs: next.tabs })
      )
      if (tab) cleanupRemovedTabs([tab])
    },
    [cancelPendingBrowserMeta, cleanupRemovedTabs, runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const closePanelTabsFor = useCallback(
    (ids: readonly string[]) => {
      const idSet = new Set(ids)
      if (idSet.size === 0) return
      for (const id of idSet) cancelPendingBrowserMeta(id)
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      const removed = currentTabs.filter((t) => idSet.has(t.id))
      const remaining = currentTabs.filter((t) => !idSet.has(t.id))
      const nextActive = resolveActiveAfterRemoteTabs(currentTabs, currentActive, remaining)
      runTabMutation(
        { tabs: remaining, active: nextActive },
        () => tunnelManager!.closeSessionTabs(tunnelDevice!, sessionId, [...idSet], { fallbackTabs: remaining })
      )
      cleanupRemovedTabs(removed)
    },
    [cancelPendingBrowserMeta, cleanupRemovedTabs, runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const reorderPanelTabsFor = useCallback(
    (orderedIds: readonly string[]) => {
      const reordered = reorderSessionPanelTabs(panelTabsRef.current, orderedIds)
      if (!reordered) return
      runTabMutation(
        { tabs: reordered, active: panelActiveRef.current },
        () =>
          tunnelManager!.reorderSessionTabs(
            tunnelDevice!,
            sessionId,
            reordered.map((t) => t.id),
            { fallbackTabs: reordered }
          )
      )
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const openBrowserUrlInPanel = useCallback(
    (url: string) => {
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      const cleanUrl = stripEphemeralPreviewAuth(url) ?? (url.trim() || undefined)
      const activeBlank = currentTabs.find((t) => t.id === currentActive && t.kind === "blank")
      const next = addBrowserTab(currentTabs, currentActive, cleanUrl, undefined, newPanelTabId)
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            ...(activeBlank ? { replaceTabId: activeBlank.id } : {}),
            fallbackTabs: next.tabs,
          }),
        { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null }
      )
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const setPanelTabBrowser = useCallback(
    (tabId: string, patch: { url?: string; title?: string }) => {
      const currentTabs = panelTabsRef.current
      const existing = currentTabs.find((t) => t.id === tabId && t.kind === "browser")
      if (!existing) return
      const normalized = normalizeBrowserTabPatch(existing, patch)
      if (!normalized) return

      const nextTabs = setPanelTabBrowserMeta(currentTabs, tabId, normalized)
      if (nextTabs === currentTabs) return

      panelTabsRef.current = nextTabs
      setPanelState({ key: panelSessionKey, tabs: nextTabs, active: panelActiveRef.current })
      writeCachedSessionPanel(panelSessionKey, { tabs: nextTabs, active: panelActiveRef.current })

      if (!tunnelManager || !tunnelDevice || offline) return
      cancelPendingBrowserMeta(tabId)
      const timer = window.setTimeout(() => {
        browserMetaTimersRef.current.delete(tabId)
        const latestTab = panelTabsRef.current.find((t) => t.id === tabId && t.kind === "browser")
        if (!latestTab) return
        const wirePatch = {
          url: stripEphemeralPreviewAuth(latestTab.url) ?? null,
          title: latestTab.title?.trim() || null,
        }
        const capturedKey = panelSessionKey
        pendingTabOpsRef.current += 1
        void tunnelManager
          .updateSessionTab(tunnelDevice, sessionId, tabId, wirePatch, {
            fallbackTabs: panelTabsRef.current,
          })
          .then((meta) => {
            pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
            if (capturedKey !== panelSessionKey) return
            if (meta?.layout && pendingTabOpsRef.current === 0) {
              applyAuthoritativeLayout(meta.layout, { force: true })
            }
          })
          .catch(() => {
            pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
          })
      }, 150)
      browserMetaTimersRef.current.set(tabId, timer)
    },
    [
      applyAuthoritativeLayout,
      cancelPendingBrowserMeta,
      offline,
      panelSessionKey,
      sessionId,
      tunnelDevice,
      tunnelManager,
    ]
  )

  const setPanelTabTerminal = useCallback(
    (tabId: string, terminalId: string | null) => {
      const currentTabs = panelTabsRef.current
      if (terminalId === (currentTabs.find((t) => t.id === tabId)?.terminalId ?? null)) return
      const nextTabs = setPanelTabTerminalId(currentTabs, tabId, terminalId)
      runTabMutation(
        { tabs: nextTabs, active: panelActiveRef.current },
        () =>
          tunnelManager!.updateSessionTab(
            tunnelDevice!,
            sessionId,
            tabId,
            { terminal_id: terminalId },
            { fallbackTabs: nextTabs }
          )
      )
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  /** Open a path in a file preview tab (optionally jumping to & highlighting a 1-based line number). */
  const openPathInPanel = useCallback(
    (path: string, line?: number) => {
      const resolved = resolveDevicePath(path, cwd)
      if (!resolved) return
      pushRecentFile(deviceId, sessionId, resolved)
      const currentTabs = panelTabsRef.current
      const targetKey = canonicalFileTabPathKey(resolved)
      const existing = currentTabs.find(
        (t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === targetKey
      )
      const next = addFileTab(currentTabs, panelActiveRef.current, resolved, newPanelTabId, line)
      if (existing) {
        // Tab already exists on the device; only focus (and jump to line) locally.
        setLocalPanelFocus(next.active, { open: true, tabs: next.tabs })
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find(
              (t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === targetKey
            )?.id ?? null,
        }
      )
    },
    [cwd, deviceId, runTabMutation, sessionId, setLocalPanelFocus, tunnelDevice, tunnelManager]
  )

  /** Open a subagent timeline in a new side-panel tab, or focus the tab already showing it. */
  const openSubagentInPanel = useCallback(
    (subagentId: string, title?: string) => {
      const currentTabs = panelTabsRef.current
      const existing = currentTabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)
      const next = addSubagentTab(currentTabs, panelActiveRef.current, subagentId, title, newPanelTabId)
      if (existing) {
        const cleanTitle = title?.trim() || undefined
        if (cleanTitle && !existing.title) {
          runTabMutation(
            { tabs: next.tabs, active: next.active, open: true },
            () =>
              tunnelManager!.updateSessionTab(
                tunnelDevice!,
                sessionId,
                existing.id,
                { title: cleanTitle },
                { fallbackTabs: next.tabs }
              )
          )
        } else {
          setLocalPanelFocus(existing.id, { open: true })
        }
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)?.id ?? null,
        }
      )
    },
    [runTabMutation, sessionId, setLocalPanelFocus, tunnelDevice, tunnelManager]
  )

  const handleTogglePanel = useCallback(() => setPanelOpenLocal(!panelOpen), [panelOpen, setPanelOpenLocal])
  const handleClosePanel = useCallback(() => setPanelOpenLocal(false), [setPanelOpenLocal])
  const handleActivatePanelTab = useCallback(
    (id: string) => {
      setLocalPanelFocus(id, { open: true })
    },
    [setLocalPanelFocus]
  )

  const panelBindings = useMemo(
    () => ({
      tabs: panelTabs,
      activeId: panelActiveId,
      onActivate: handleActivatePanelTab,
      onCloseTab: closePanelTabFor,
      onCloseTabs: closePanelTabsFor,
      onReorderTabs: reorderPanelTabsFor,
      onNewTab: addBlankPanelTab,
      onOpenView: openPanelView,
      onOpenPath: openPathInPanel,
      onOpenSubagent: openSubagentInPanel,
      onOpenBrowserUrl: openBrowserUrlInPanel,
      onBrowserMeta: setPanelTabBrowser,
      onTerminal: setPanelTabTerminal,
      onClose: handleClosePanel,
    }),
    [
      addBlankPanelTab,
      closePanelTabFor,
      closePanelTabsFor,
      handleActivatePanelTab,
      handleClosePanel,
      openBrowserUrlInPanel,
      openPanelView,
      openPathInPanel,
      openSubagentInPanel,
      panelActiveId,
      panelTabs,
      reorderPanelTabsFor,
      setPanelTabBrowser,
      setPanelTabTerminal,
    ]
  )

  return {
    rowRef,
    rowWidth,
    panelDocked,
    panelCap,
    panelWidthSpec,
    panelOpen,
    panelBindings,
    setPanel: setPanelOpenLocal,
    handleTogglePanel,
    openBrowserUrlInPanel,
    openPathInPanel,
    openSubagentInPanel,
  }
}
