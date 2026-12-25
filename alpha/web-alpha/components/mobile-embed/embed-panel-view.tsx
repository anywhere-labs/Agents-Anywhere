"use client"

// Embedded `panel` view (`chrome.route.kind === "panel"`):
// Directly reuses `SidePanel` (file tree, code/Markdown/HTML/image preview, Git Status & Diff,
// xterm.js terminal, and Subagent/Plan/Checklist slots) inside the native panel Sheet, with
// 1:1 Web v3 multi-device tab synchronization (`aa/layout` + `openSessionTab` / `updateSessionTab` /
// `closeSessionTabs` / `reorderSessionTabs`). Active tab focus stays strictly client-local.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { OpenTarget, ThreadEnv } from "@/components/conversation/env"
import { SidePanel, type PanelTabSpec, type PanelViewKind } from "@/components/conversation/side-panel"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { loadDeviceImage } from "@/lib/attachments/previews"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import { fileRefOfUrl, resolveOpenTarget } from "@/lib/file-refs"
import { useI18n } from "@/components/i18n-provider"
import { dispatchAppRouteToMobileBridge } from "@/lib/nav-links"
import type { SessionLayout, WorkbenchSessionMeta } from "@/lib/generated/device"
import { useHostMirror, useHostTunnelManager } from "@/lib/kernel"
import { isNativeExternalDocumentPath } from "@/lib/mobile-embed/native-ui"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import type { Control } from "@/lib/types/v3"
import { DEFAULT_SUBAGENT_DETAIL, useLocalPrefs } from "@/lib/workbench/local-prefs"
import {
  addFileTab,
  addPanelTab,
  addSubagentTab,
  closePanelTab,
  DEFAULT_PANEL_TABS,
  fromSessionLayout,
  mergeSessionPanelTabs,
  navigatePanelTab,
  readCachedSessionPanel,
  resolveActiveAfterRemoteTabs,
  setPanelTabTerminalId,
  toSessionLayoutTab,
  writeCachedSessionPanel,
} from "@/lib/workbench/panel-tabs"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import { canonicalFileTabPathKey, resolveDevicePath } from "@/lib/workbench/tree"

const newPanelTabId = () => `tab:${randomUuid()}`

function extractLayout(rawSession: unknown): SessionLayout | null {
  if (!rawSession || typeof rawSession !== "object") return null
  const rec = rawSession as {
    ext?: Record<string, unknown>
    extensions?: Record<string, unknown>
    layout?: unknown
  }
  const extVal = rec.ext?.["aa/layout"] ?? rec.extensions?.["aa/layout"]
  const candidate = extVal ?? rec.layout
  if (!candidate || typeof candidate !== "object") return null
  const layout = candidate as SessionLayout
  if (!Array.isArray(layout.tabs)) return null
  return layout
}

function EmbedPanelContent({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge, theme } = useMobileEmbed()
  const tunnelManager = useHostTunnelManager()
  const accountId = useHostMirror((s) => s.accountId)
  const [localPrefs] = useLocalPrefs(accountId ?? "mobile::native")

  const deviceId = route.device_id ?? ""
  const sessionId = route.session_id ?? ""
  const panelSessionKey = `${deviceId}:${sessionId}`

  const tunnelDevice = useMemo(
    () =>
      deviceId
        ? {
            id: deviceId,
            mode_hint: route.encrypted ? ("encrypted" as const) : ("normal" as const),
            presence: "online" as const,
          }
        : null,
    [deviceId, route.encrypted]
  )

  const initialPanel = useMemo(() => {
    const cached = sessionId ? readCachedSessionPanel(panelSessionKey) : null
    return mergeSessionPanelTabs(null, cached)
    // Seed initial render for a session before live layout hydration arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelSessionKey])

  const [panelState, setPanelState] = useState<{
    key: string
    tabs: PanelTabSpec[]
    active: string | null
  }>(() => ({ key: panelSessionKey, ...initialPanel }))

  const currentPanel =
    panelState.key === panelSessionKey ? panelState : { key: panelSessionKey, ...initialPanel }
  const tabs = currentPanel.tabs
  const activeId =
    currentPanel.active && tabs.some((tab) => tab.id === currentPanel.active)
      ? currentPanel.active
      : (tabs[0]?.id ?? null)

  const [sessionCwdState, setSessionCwdState] = useState<{ key: string; cwd?: string }>(() => ({
    key: panelSessionKey,
    cwd: undefined,
  }))
  const sessionCwd = sessionCwdState.key === panelSessionKey ? sessionCwdState.cwd : undefined
  const sessionCwdRef = useRef<{ key: string; cwd?: string }>({
    key: panelSessionKey,
    cwd: undefined,
  })
  const [hydratedSessionKey, setHydratedSessionKey] = useState<string>("")
  const [control, setControl] = useState<Control | null>(null)

  const getActiveSessionCwd = useCallback(
    () => (sessionCwdRef.current.key === panelSessionKey ? sessionCwdRef.current.cwd : sessionCwd),
    [panelSessionKey, sessionCwd]
  )
  const updateSessionCwd = useCallback(
    (nextCwd: string | undefined) => {
      if (!nextCwd) return
      sessionCwdRef.current = { key: panelSessionKey, cwd: nextCwd }
      setSessionCwdState({ key: panelSessionKey, cwd: nextCwd })
    },
    [panelSessionKey]
  )

  const panelTabsRef = useRef<PanelTabSpec[]>(tabs)
  const panelActiveRef = useRef<string | null>(activeId)
  const latestRemoteLayoutRef = useRef<SessionLayout | null>(null)
  const pendingTabOpsRef = useRef(0)
  const appliedRevRef = useRef<{ key: string; revision: number }>({ key: "", revision: -1 })
  const hydratedSessionKeyRef = useRef<string>("")
  const [routeSeq, setRouteSeq] = useState(0)

  useEffect(() => {
    return bridge.on("chrome.route", (msg) => {
      if (msg.kind === "panel") {
        setRouteSeq((n) => n + 1)
      }
    })
  }, [bridge])

  useEffect(() => {
    panelTabsRef.current = tabs
    panelActiveRef.current = activeId
  }, [activeId, tabs])

  useEffect(() => {
    pendingTabOpsRef.current = 0
    latestRemoteLayoutRef.current = null
    appliedRevRef.current = { key: panelSessionKey, revision: -1 }
    hydratedSessionKeyRef.current = ""
    const cached = sessionId ? readCachedSessionPanel(panelSessionKey) : null
    const seeded = mergeSessionPanelTabs(null, cached)
    panelTabsRef.current = seeded.tabs
    panelActiveRef.current = seeded.active
    setPanelState({ key: panelSessionKey, tabs: seeded.tabs, active: seeded.active })
    sessionCwdRef.current = { key: panelSessionKey, cwd: undefined }
    setSessionCwdState({ key: panelSessionKey, cwd: undefined })
    setControl(null)
  }, [panelSessionKey, sessionId])

  const applyAuthoritativeLayout = useCallback(
    (
      nextLayout: SessionLayout,
      opts?: { force?: boolean; preferredActive?: (remoteTabs: PanelTabSpec[]) => string | null }
    ) => {
      latestRemoteLayoutRef.current = nextLayout
      const nextRev = typeof nextLayout.revision === "number" ? nextLayout.revision : -1
      // Never regress to a strictly older revision, even during forced hydration.
      if (
        nextRev >= 0 &&
        appliedRevRef.current.key === panelSessionKey &&
        nextRev < appliedRevRef.current.revision
      ) {
        return
      }
      if (!opts?.force && pendingTabOpsRef.current > 0) {
        return
      }
      if (nextRev >= 0) {
        const currentRev =
          appliedRevRef.current.key === panelSessionKey ? appliedRevRef.current.revision : -1
        appliedRevRef.current = { key: panelSessionKey, revision: Math.max(currentRev, nextRev) }
      }
      const prevTabs = panelTabsRef.current
      const prevActive = panelActiveRef.current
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

      panelTabsRef.current = remoteTabs
      panelActiveRef.current = nextActive
      setPanelState({ key: panelSessionKey, tabs: remoteTabs, active: nextActive })
      if (sessionId) {
        writeCachedSessionPanel(panelSessionKey, { tabs: remoteTabs, active: nextActive })
      }
    },
    [panelSessionKey, sessionId]
  )

  const setLocalFocus = useCallback(
    (nextActive: string | null, nextTabs?: PanelTabSpec[]) => {
      const targetTabs = nextTabs ?? panelTabsRef.current
      const resolvedActive =
        nextActive && targetTabs.some((tab) => tab.id === nextActive)
          ? nextActive
          : (targetTabs[0]?.id ?? null)
      panelTabsRef.current = targetTabs
      panelActiveRef.current = resolvedActive
      setPanelState({ key: panelSessionKey, tabs: targetTabs, active: resolvedActive })
      if (sessionId) {
        writeCachedSessionPanel(panelSessionKey, { tabs: targetTabs, active: resolvedActive })
      }
    },
    [panelSessionKey, sessionId]
  )

  const runTabMutation = useCallback(
    (
      optimistic: { tabs: PanelTabSpec[]; active: string | null },
      rpc: () => Promise<WorkbenchSessionMeta>,
      opts?: { preferredActiveOnResolve?: (remoteTabs: PanelTabSpec[]) => string | null }
    ) => {
      const nextTabs = optimistic.tabs
      const nextActive =
        optimistic.active && nextTabs.some((tab) => tab.id === optimistic.active)
          ? optimistic.active
          : (nextTabs[0]?.id ?? null)
      panelTabsRef.current = nextTabs
      panelActiveRef.current = nextActive
      setPanelState({ key: panelSessionKey, tabs: nextTabs, active: nextActive })
      if (sessionId) {
        writeCachedSessionPanel(panelSessionKey, { tabs: nextTabs, active: nextActive })
      }
      if (!tunnelManager || !tunnelDevice || !sessionId) return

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
            const appliedRev =
              appliedRevRef.current.key === panelSessionKey ? appliedRevRef.current.revision : -1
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
    [applyAuthoritativeLayout, panelSessionKey, sessionId, tunnelDevice, tunnelManager]
  )

  const openNewTab = useCallback(() => {
    const next = addPanelTab(panelTabsRef.current, panelActiveRef.current, "blank", newPanelTabId)
    const created = next.tabs.find((t) => t.id === next.active)
    if (!created) return
    runTabMutation(
      next,
      () =>
        tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
          fallbackTabs: next.tabs,
        }),
      { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null }
    )
  }, [runTabMutation, sessionId, tunnelDevice, tunnelManager])

  const openView = useCallback(
    (kind: PanelViewKind) => {
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      if (kind === "files" || kind === "diff") {
        const existing = currentTabs.find((t) => t.kind === kind)
        if (existing) {
          setLocalFocus(existing.id)
          return
        }
      }
      const active = currentTabs.find((tab) => tab.id === currentActive)
      if (active && active.kind === "blank") {
        const next = navigatePanelTab(currentTabs, active.id, kind)
        const targetTab = next.tabs.find((t) => t.id === next.active)
        if (!targetTab) return
        runTabMutation(
          next,
          () =>
            tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(targetTab), {
              replaceTabId: active.id,
              fallbackTabs: next.tabs,
            }),
          {
            preferredActiveOnResolve: (remoteTabs) =>
              remoteTabs.find(
                (t) =>
                  t.id === targetTab.id ||
                  ((kind === "files" || kind === "diff") && t.kind === kind)
              )?.id ?? null,
          }
        )
        return
      }
      const next = addPanelTab(currentTabs, currentActive, kind, newPanelTabId)
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        next,
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find(
              (t) =>
                t.id === created.id ||
                ((kind === "files" || kind === "diff") && t.kind === kind)
            )?.id ?? null,
        }
      )
    },
    [runTabMutation, sessionId, setLocalFocus, tunnelDevice, tunnelManager]
  )

  const openPath = useCallback(
    (path: string, line?: number) => {
      const effectiveCwd = getActiveSessionCwd()
      const resolved = resolveDevicePath(path, effectiveCwd)
      if (!resolved) return
      if (isNativeExternalDocumentPath(resolved) && deviceId) {
        bridge.navOpenFile(deviceId, resolved, line)
        return
      }
      const currentTabs = panelTabsRef.current
      const targetKey = canonicalFileTabPathKey(resolved)
      const existing = currentTabs.find(
        (t) =>
          t.kind === "file" &&
          t.path &&
          canonicalFileTabPathKey(resolveDevicePath(t.path, effectiveCwd)) === targetKey
      )
      const next = addFileTab(
        currentTabs,
        panelActiveRef.current,
        existing?.path ?? resolved,
        newPanelTabId,
        line
      )
      if (existing) {
        setLocalFocus(next.active, next.tabs)
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        next,
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find(
              (t) =>
                t.id === created.id ||
                (t.kind === "file" &&
                  t.path &&
                  canonicalFileTabPathKey(resolveDevicePath(t.path, effectiveCwd)) === targetKey)
            )?.id ?? null,
        }
      )
    },
    [bridge, deviceId, getActiveSessionCwd, runTabMutation, sessionId, setLocalFocus, tunnelDevice, tunnelManager]
  )

  const openSubagent = useCallback(
    (subagentId: string, title?: string) => {
      const currentTabs = panelTabsRef.current
      const existing = currentTabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)
      const next = addSubagentTab(currentTabs, panelActiveRef.current, subagentId, title, newPanelTabId)
      if (existing) {
        setLocalFocus(next.active, next.tabs)
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        next,
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find((t) => t.id === created.id || (t.kind === "subagent" && t.subagentId === subagentId))
              ?.id ?? null,
        }
      )
    },
    [runTabMutation, sessionId, setLocalFocus, tunnelDevice, tunnelManager]
  )

  const closeTab = useCallback(
    (id: string) => {
      const currentTabs = panelTabsRef.current
      const target = currentTabs.find((t) => t.id === id)
      const next = closePanelTab(currentTabs, panelActiveRef.current, id)
      runTabMutation(next, () =>
        tunnelManager!.closeSessionTabs(tunnelDevice!, sessionId, [id], { fallbackTabs: next.tabs })
      )
      if (target?.kind === "terminal" && target.terminalId && tunnelManager && tunnelDevice) {
        void tunnelManager.closeTerminal(tunnelDevice, target.terminalId).catch(() => undefined)
      }
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const closeTabs = useCallback(
    (ids: readonly string[]) => {
      const idSet = new Set(ids)
      if (idSet.size === 0) return
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      const removed = currentTabs.filter((t) => idSet.has(t.id))
      const remaining = currentTabs.filter((t) => !idSet.has(t.id))
      const nextActive = resolveActiveAfterRemoteTabs(currentTabs, currentActive, remaining)
      runTabMutation(
        { tabs: remaining, active: nextActive },
        () =>
          tunnelManager!.closeSessionTabs(tunnelDevice!, sessionId, [...idSet], {
            fallbackTabs: remaining,
          })
      )
      for (const tab of removed) {
        if (tab.kind === "terminal" && tab.terminalId && tunnelManager && tunnelDevice) {
          void tunnelManager.closeTerminal(tunnelDevice, tab.terminalId).catch(() => undefined)
        }
      }
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const reorderTabs = useCallback(
    (orderedIds: string[]) => {
      const currentTabs = panelTabsRef.current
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
        return
      }
      runTabMutation({ tabs: reordered, active: panelActiveRef.current }, () =>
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

  const handleTerminal = useCallback(
    (tabId: string, terminalId: string | null) => {
      const nextTabs = setPanelTabTerminalId(panelTabsRef.current, tabId, terminalId)
      runTabMutation({ tabs: nextTabs, active: panelActiveRef.current }, () =>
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

  // Apply explicit native `chrome.route` deep-link intents (file / subagent / terminal / diff / files).
  // Opening the panel with `tab: "restore"` or empty `tab` preserves the device-synced tab strip untouched.
  const routeIntentKey = `${panelSessionKey}|${routeSeq}|${route.tab ?? ""}|${route.path ?? ""}|${route.slot_id ?? ""}|${route.terminal_id ?? ""}`
  const appliedIntentRef = useRef<string>("")
  const applyRouteIntent = useCallback(() => {
    const tab = route.tab
    if (!tab || tab === "restore") return
    if (tab === "file" && route.path) {
      const fileRef = fileRefOfUrl(route.path)
      const resolved = resolveDevicePath(fileRef ? fileRef.path : route.path, getActiveSessionCwd())
      if (!resolved) return
      if (isNativeExternalDocumentPath(resolved)) {
        if (deviceId) bridge.navOpenFile(deviceId, resolved, fileRef?.line)
        return
      }
      openPath(resolved, fileRef?.line)
      return
    }
    if (tab === "subagent" && route.slot_id) {
      openSubagent(route.slot_id)
      return
    }
    if (tab === "terminal") {
      const currentTabs = panelTabsRef.current
      const existing = route.terminal_id
        ? currentTabs.find((t) => t.kind === "terminal" && t.terminalId === route.terminal_id)
        : currentTabs.find((t) => t.kind === "terminal")
      if (existing) {
        setLocalFocus(existing.id)
      } else {
        const created: PanelTabSpec = {
          id: newPanelTabId(),
          kind: "terminal",
          ...(route.terminal_id ? { terminalId: route.terminal_id } : {}),
        }
        const nextTabs = [...currentTabs, created]
        runTabMutation(
          { tabs: nextTabs, active: created.id },
          () =>
            tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
              fallbackTabs: nextTabs,
            }),
          { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null }
        )
      }
      return
    }
    if (tab === "files" || tab === "diff" || tab === "blank") {
      const existing = panelTabsRef.current.find((t) => t.kind === tab)
      if (existing) {
        setLocalFocus(existing.id)
      } else {
        openView(tab)
      }
    }
  }, [
    bridge,
    deviceId,
    getActiveSessionCwd,
    openPath,
    openSubagent,
    openView,
    route.path,
    route.slot_id,
    route.tab,
    route.terminal_id,
    runTabMutation,
    sessionId,
    setLocalFocus,
    tunnelDevice,
    tunnelManager,
  ])

  const latestRouteIntentKeyRef = useRef<string>(routeIntentKey)
  const applyRouteIntentRef = useRef(applyRouteIntent)
  useEffect(() => {
    latestRouteIntentKeyRef.current = routeIntentKey
    applyRouteIntentRef.current = applyRouteIntent
  }, [applyRouteIntent, routeIntentKey])

  // Hydrate authoritative session `aa/layout`, `cwd`, and live `slots`, and watch `aap.v1.Sessions/watch`
  // so tabs opened/closed/reordered on Web or Desktop appear here in real time (without stealing local focus).
  useEffect(() => {
    if (!tunnelManager || !tunnelDevice || !sessionId) return
    let alive = true
    const ac = new AbortController()

    void (async () => {
      try {
        const [sessionRes, slots] = await Promise.all([
          bridge.rpcUnary<{
            session?: {
              cwd?: string
              ext?: Record<string, unknown>
              extensions?: Record<string, unknown>
            }
          }>(
            tunnelDevice.id,
            "aap.v1.Sessions",
            "get_session",
            { session_id: sessionId },
            { signal: ac.signal }
          ),
          tunnelManager.getSessionSlots(tunnelDevice, sessionId).catch(() => []),
        ])
        if (!alive) return
        if (sessionRes?.session?.cwd) updateSessionCwd(sessionRes.session.cwd)
        const remoteLayout = extractLayout(sessionRes?.session)
        if (remoteLayout) {
          applyAuthoritativeLayout(remoteLayout)
        } else if (panelTabsRef.current.length === 0) {
          setLocalFocus(DEFAULT_PANEL_TABS[0]?.id ?? null, [...DEFAULT_PANEL_TABS])
        }
        if (slots.length > 0) {
          setControl({
            state: "idle",
            steer: "none",
            pending: [],
            queued: [],
            slots,
          })
        }
      } catch {
        // Panel still works with cached tabs & fallback directory when session lookup is unavailable.
      }
      if (!alive) return
      hydratedSessionKeyRef.current = panelSessionKey
      setHydratedSessionKey(panelSessionKey)
      const pendingKey = latestRouteIntentKeyRef.current
      if (appliedIntentRef.current !== pendingKey) {
        appliedIntentRef.current = pendingKey
        applyRouteIntentRef.current()
      }
    })()

    // Live watch stream for multi-device tab updates (`session_upsert` / `snapshot` carrying `ext["aa/layout"]`).
    const stream = bridge.rpcServerStream<{
      type?: string
      session?: { cwd?: string; ext?: Record<string, unknown>; extensions?: Record<string, unknown> }
      snapshot?: {
        session?: { cwd?: string; ext?: Record<string, unknown>; extensions?: Record<string, unknown> }
      }
    }>(
      tunnelDevice.id,
      "aap.v1.Sessions",
      "watch",
      {
        session_id: sessionId,
        max_turns: 0,
        include_commands: false,
        slot_kinds: ["timeline", "checklist"],
      },
      { signal: ac.signal }
    )
    void (async () => {
      try {
        for await (const ev of stream) {
          if (!alive || ac.signal.aborted) break
          const liveSession = ev?.session ?? ev?.snapshot?.session
          if (liveSession?.cwd) updateSessionCwd(liveSession.cwd)
          const layout = extractLayout(liveSession)
          if (layout) {
            applyAuthoritativeLayout(layout)
          }
        }
      } catch {
        // Stream ends cleanly on dismiss or offline.
      }
    })()

    return () => {
      alive = false
      ac.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyAuthoritativeLayout, bridge, panelSessionKey, sessionId, tunnelDevice, tunnelManager, updateSessionCwd])

  // Apply subsequent native route intents ONLY after initial `get_session` hydration has settled,
  // so clicking a file in chat never races against initial hydration and gets overwritten locally.
  useEffect(() => {
    if (!route.tab || route.tab === "restore") return
    if (hydratedSessionKeyRef.current !== panelSessionKey) return
    if (appliedIntentRef.current === routeIntentKey) return
    appliedIntentRef.current = routeIntentKey
    applyRouteIntent()
  }, [applyRouteIntent, panelSessionKey, route.tab, routeIntentKey])

  // Tapping native `+` dispatches `chrome.action_trigger` (`action_id: "panel.new_tab"`).
  useEffect(() => {
    return bridge.on("chrome.action_trigger", (msg) => {
      if (msg.action_id === "panel.new_tab") {
        openNewTab()
      }
    })
  }, [bridge, openNewTab])

  const threadEnv = useMemo<ThreadEnv>(
    () => ({
      me: route.me ?? "",
      approvals: "host",
      reduceMotion: false,
      imageSrc: (path, mime, _name, opts) => {
        const resolved = resolveDevicePath(path, getActiveSessionCwd())
        if (deviceId && resolved) {
          if (bridge.transport === "ios") {
            const query = new URLSearchParams({ path: resolved })
            if (mime) query.set("mime", mime)
            if (opts?.cacheBust) {
              query.set("v", String(opts.cacheBust))
              query.set("reload", "1")
            }
            return `aa-app://device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
          }
          if (bridge.transport === "android-webmsg" || bridge.transport === "android-jsi") {
            const query = new URLSearchParams({ path: resolved })
            if (mime) query.set("mime", mime)
            if (opts?.cacheBust) {
              query.set("v", String(opts.cacheBust))
              query.set("reload", "1")
            }
            return `https://appassets.androidplatform.net/__aa/device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
          }
        }
        return ""
      },
      loadImage:
        tunnelManager && tunnelDevice
          ? async (path, mime, opts) => {
              const resolved = resolveDevicePath(path, getActiveSessionCwd())
              if (!resolved) return null
              if (deviceId) {
                if (bridge.transport === "ios") {
                  const query = new URLSearchParams({ path: resolved })
                  if (mime) query.set("mime", mime)
                  if (opts?.force) {
                    query.set("v", String(Date.now()))
                    query.set("reload", "1")
                  }
                  return `aa-app://device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
                }
                if (bridge.transport === "android-webmsg" || bridge.transport === "android-jsi") {
                  const query = new URLSearchParams({ path: resolved })
                  if (mime) query.set("mime", mime)
                  if (opts?.force) {
                    query.set("v", String(Date.now()))
                    query.set("reload", "1")
                  }
                  return `https://appassets.androidplatform.net/__aa/device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
                }
              }
              if (opts?.force) {
                sharedFilePreviewCache.delete(tunnelDevice.id, resolved)
              }
              return loadDeviceImage(tunnelManager, tunnelDevice, resolved, mime, opts)
            }
          : undefined,
      answer: () => undefined,
      open: (target: OpenTarget) => {
        const resolved = resolveOpenTarget(target, getActiveSessionCwd())
        if (resolved.kind === "app_route") {
          bridge.haptic("light")
          dispatchAppRouteToMobileBridge(bridge, resolved.route, {
            unsupportedMessage: t("nav.updateAppForLink"),
          })
        } else if (resolved.kind === "url") bridge.navOpenLink(resolved.url)
        else if (resolved.kind === "drive") bridge.navOpenDrive(resolved.ref)
        else if (resolved.path) openPath(resolved.path, resolved.line)
      },
      openSubagent,
      copy: (text) => {
        bridge.copy(text)
        bridge.haptic("success")
      },
      haptic: (style) => bridge.haptic(style),
      getSlot:
        tunnelManager && tunnelDevice && sessionId
          ? (slotId) => tunnelManager.getSlot(tunnelDevice, sessionId, slotId)
          : undefined,
      watchSlot:
        tunnelManager && tunnelDevice && sessionId
          ? (slotId, signal) => tunnelManager.watchSlot(tunnelDevice, sessionId, slotId, signal)
          : undefined,
      sessionMeta: sessionId
        ? {
            id: sessionId,
            agent: "",
            cwd: sessionCwd ?? "",
            title: "",
          }
        : undefined,
      markdownControls: {
        table: { copy: true, download: false, fullscreen: false },
        code: true,
        mermaid: false,
        image: false,
      },
    }),
    [
      bridge,
      deviceId,
      getActiveSessionCwd,
      openPath,
      openSubagent,
      route.me,
      sessionCwd,
      sessionId,
      t,
      tunnelDevice,
      tunnelManager,
    ]
  )

  const cwdPending = Boolean(
    sessionId && tunnelManager && tunnelDevice && !sessionCwd && hydratedSessionKey !== panelSessionKey
  )

  const activeTabKind = useMemo(
    () => tabs.find((tab) => tab.id === activeId)?.kind ?? "blank",
    [activeId, tabs]
  )

  // Notify the native sheet container whenever the active tab changes inside `<SidePanel>` so
  // `TerminalExtraKeysBar` mounts/unmounts accurately across internal tab switches.
  useEffect(() => {
    bridge.setChromeActions({ subtitle: activeTabKind, actions: [] })
  }, [activeTabKind, bridge])

  return (
    <main
      data-embed-view="panel"
      data-active-tab={activeTabKind}
      className="aa-mobile-embed-sheet bg-background text-foreground flex h-dvh w-full flex-col"
    >
      <SidePanel
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        sessionId={sessionId}
        cwd={sessionCwd}
        cwdPending={cwdPending}
        messages={[]}
        control={control}
        threadEnv={threadEnv}
        detail={localPrefs.subagentDetail ?? DEFAULT_SUBAGENT_DETAIL}
        tabs={tabs}
        activeId={activeId}
        onActivate={(id) => setLocalFocus(id)}
        onCloseTab={closeTab}
        onCloseTabs={closeTabs}
        onReorderTabs={reorderTabs}
        onNewTab={openNewTab}
        onOpenView={openView}
        onOpenPath={openPath}
        onOpenSubagent={openSubagent}
        onOpenBrowserUrl={(url) => bridge.navOpenPreview(url)}
        onTerminal={handleTerminal}
        onClose={() => bridge.navOpenPanel({ tab: "close" })}
        clearWinTitlebar={false}
        hideTopControls
        className="min-h-0 flex-1"
      />
    </main>
  )
}

export default function EmbedPanelView({ route }: { route: BridgeRoute }) {
  return (
    <DriveTransfersProvider>
      <EmbedPanelContent route={route} />
    </DriveTransfersProvider>
  )
}
