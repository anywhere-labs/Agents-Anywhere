"use client"

// Embedded `panel` view (`chrome.route.kind === "panel"`):
// Directly reuses `SidePanel` (file tree, code/Markdown/HTML/image preview, Git Status & Diff,
// xterm.js terminal, and Subagent/Plan/Checklist slots) inside the native panel Sheet.

import { useCallback, useEffect, useMemo, useState } from "react"

import type { OpenTarget, ThreadEnv } from "@/components/conversation/env"
import { SidePanel, type PanelTabSpec, type PanelViewKind } from "@/components/conversation/side-panel"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import { isNativeExternalDocumentPath } from "@/lib/mobile-embed/native-ui"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { Control } from "@/lib/types/v3"

let panelTabSeq = 0
function nextPanelTabId(prefix: string): string {
  panelTabSeq += 1
  return `${prefix}-${panelTabSeq}`
}

function buildInitialTab(route: BridgeRoute): PanelTabSpec {
  const tab = route.tab ?? "files"
  if (tab === "file" && route.path) {
    return { id: nextPanelTabId("file"), kind: "file", path: route.path }
  }
  if (tab === "subagent" && route.slot_id) {
    return { id: nextPanelTabId("slot"), kind: "subagent", subagentId: route.slot_id }
  }
  if (tab === "terminal") {
    return {
      id: nextPanelTabId("term"),
      kind: "terminal",
      ...(route.terminal_id ? { terminalId: route.terminal_id } : {}),
    }
  }
  if (tab === "diff" || tab === "blank" || tab === "files") {
    return { id: nextPanelTabId(tab), kind: tab }
  }
  return { id: nextPanelTabId("files"), kind: "files" }
}

function EmbedPanelContent({ route }: { route: BridgeRoute }) {
  const { bridge, theme } = useMobileEmbed()
  const { tunnelManager } = useWorkbench()

  const deviceId = route.device_id ?? ""
  const sessionId = route.session_id ?? ""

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

  const [tabs, setTabs] = useState<PanelTabSpec[]>(() => [buildInitialTab(route)])
  const [activeId, setActiveId] = useState<string | null>(() => tabs[0]?.id ?? null)
  const [sessionCwd, setSessionCwd] = useState<string | undefined>(undefined)
  const [control, setControl] = useState<Control | null>(null)
  const sessionKey = `${deviceId}::${sessionId}`
  const routeKey = `${deviceId}|${sessionId}|${route.tab ?? ""}|${route.path ?? ""}|${route.slot_id ?? ""}|${route.terminal_id ?? ""}`
  const [prevSessionKey, setPrevSessionKey] = useState(sessionKey)
  const [prevRouteKey, setPrevRouteKey] = useState(routeKey)

  // Adjust panel tabs synchronously during render when native pushes a new `chrome.route`.
  if (routeKey !== prevRouteKey) {
    setPrevRouteKey(routeKey)
    if (sessionKey !== prevSessionKey) {
      setPrevSessionKey(sessionKey)
      const fresh = buildInitialTab(route)
      setTabs([fresh])
      setActiveId(fresh.id)
    } else if (route.tab === "file" && route.path && !isNativeExternalDocumentPath(route.path)) {
      const existing = tabs.find((tab) => tab.kind === "file" && tab.path === route.path)
      if (existing) {
        setActiveId(existing.id)
      } else {
        const created: PanelTabSpec = { id: nextPanelTabId("file"), kind: "file", path: route.path }
        setTabs([...tabs, created])
        setActiveId(created.id)
      }
    } else if (route.tab === "subagent" && route.slot_id) {
      const existing = tabs.find(
        (tab) => tab.kind === "subagent" && tab.subagentId === route.slot_id
      )
      if (existing) {
        setActiveId(existing.id)
      } else {
        const created: PanelTabSpec = {
          id: nextPanelTabId("slot"),
          kind: "subagent",
          subagentId: route.slot_id,
        }
        setTabs([...tabs, created])
        setActiveId(created.id)
      }
    } else if (route.tab === "terminal") {
      const existing = route.terminal_id
        ? tabs.find((tab) => tab.kind === "terminal" && tab.terminalId === route.terminal_id)
        : tabs.find((tab) => tab.kind === "terminal")
      if (existing) {
        setActiveId(existing.id)
      } else {
        const created: PanelTabSpec = {
          id: nextPanelTabId("term"),
          kind: "terminal",
          ...(route.terminal_id ? { terminalId: route.terminal_id } : {}),
        }
        setTabs([...tabs, created])
        setActiveId(created.id)
      }
    } else if (route.tab === "files" || route.tab === "diff" || route.tab === "blank") {
      const existing = tabs.find((tab) => tab.kind === route.tab)
      if (existing) {
        setActiveId(existing.id)
      } else {
        const created: PanelTabSpec = { id: nextPanelTabId(route.tab), kind: route.tab }
        setTabs([...tabs, created])
        setActiveId(created.id)
      }
    }
  }

  // Delegate PDF/Office file routes straight to native QuickLook / Intent viewer.
  useEffect(() => {
    if (route.tab === "file" && route.path && isNativeExternalDocumentPath(route.path) && deviceId) {
      bridge.navOpenFile(deviceId, route.path)
    }
  }, [bridge, deviceId, route.path, route.tab])

  // Hydrate session cwd & slots for Files / Diff / Terminal / New Tab views.
  useEffect(() => {
    if (!tunnelManager || !tunnelDevice || !sessionId) return
    let alive = true
    void (async () => {
      try {
        const [{ session }, slots] = await Promise.all([
          bridge.rpcUnary<{ session: { cwd?: string } }>(
            tunnelDevice.id,
            "aap.v1.Sessions",
            "get_session",
            { session_id: sessionId }
          ),
          tunnelManager.getSessionSlots(tunnelDevice, sessionId).catch(() => []),
        ])
        if (!alive) return
        if (session?.cwd) setSessionCwd(session.cwd)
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
        // Panel still works with fallback root directory when session lookup is unavailable.
      }
    })()
    return () => {
      alive = false
    }
  }, [bridge, sessionId, tunnelDevice, tunnelManager])

  const openNewTab = useCallback(() => {
    const created: PanelTabSpec = { id: nextPanelTabId("blank"), kind: "blank" }
    setTabs((prev) => [...prev, created])
    setActiveId(created.id)
  }, [])

  const openView = useCallback(
    (kind: PanelViewKind) => {
      setTabs((prev) => {
        const current = prev.find((tab) => tab.id === activeId)
        if (current?.kind === "blank") {
          return prev.map((tab) => (tab.id === current.id ? { id: tab.id, kind } : tab))
        }
        if (kind !== "terminal") {
          const existing = prev.find((tab) => tab.kind === kind)
          if (existing) {
            setActiveId(existing.id)
            return prev
          }
        }
        const created: PanelTabSpec = { id: nextPanelTabId(kind), kind }
        setActiveId(created.id)
        return [...prev, created]
      })
    },
    [activeId]
  )

  const openPath = useCallback(
    (path: string, line?: number) => {
      if (isNativeExternalDocumentPath(path) && deviceId) {
        bridge.navOpenFile(deviceId, path, line)
        return
      }
      setTabs((prev) => {
        const existing = prev.find((tab) => tab.kind === "file" && tab.path === path)
        if (existing) {
          setActiveId(existing.id)
          return prev
        }
        const created: PanelTabSpec = { id: nextPanelTabId("file"), kind: "file", path }
        setActiveId(created.id)
        return [...prev, created]
      })
    },
    [bridge, deviceId]
  )

  const openSubagent = useCallback((subagentId: string, title?: string) => {
    setTabs((prev) => {
      const existing = prev.find(
        (tab) => tab.kind === "subagent" && tab.subagentId === subagentId
      )
      if (existing) {
        setActiveId(existing.id)
        return prev
      }
      const created: PanelTabSpec = {
        id: nextPanelTabId("slot"),
        kind: "subagent",
        subagentId,
        ...(title ? { title } : {}),
      }
      setActiveId(created.id)
      return [...prev, created]
    })
  }, [])

  const closeTab = useCallback(
    (id: string) => {
      setTabs((prev) => {
        const next = prev.filter((tab) => tab.id !== id)
        if (next.length === 0) {
          const fallback: PanelTabSpec = { id: nextPanelTabId("blank"), kind: "blank" }
          setActiveId(fallback.id)
          return [fallback]
        }
        if (activeId === id) {
          setActiveId(next[next.length - 1]!.id)
        }
        return next
      })
    },
    [activeId]
  )

  const closeTabs = useCallback(
    (ids: readonly string[]) => {
      const removeSet = new Set(ids)
      setTabs((prev) => {
        const next = prev.filter((tab) => !removeSet.has(tab.id))
        if (next.length === 0) {
          const fallback: PanelTabSpec = { id: nextPanelTabId("blank"), kind: "blank" }
          setActiveId(fallback.id)
          return [fallback]
        }
        if (activeId && removeSet.has(activeId)) {
          setActiveId(next[next.length - 1]!.id)
        }
        return next
      })
    },
    [activeId]
  )

  const reorderTabs = useCallback((orderedIds: string[]) => {
    setTabs((prev) => {
      const byId = new Map(prev.map((tab) => [tab.id, tab]))
      const ordered = orderedIds
        .map((id) => byId.get(id))
        .filter((tab): tab is PanelTabSpec => tab !== undefined)
      return ordered.length === prev.length ? ordered : prev
    })
  }, [])

  const handleTerminal = useCallback((tabId: string, terminalId: string | null) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === tabId
          ? { ...tab, ...(terminalId ? { terminalId } : { terminalId: undefined }) }
          : tab
      )
    )
  }, [])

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
      reduceMotion: theme.reduce_motion,
      imageSrc: () => "",
      answer: () => undefined,
      open: (target: OpenTarget) => {
        if (target.kind === "url") bridge.navOpenLink(target.url)
        else if (target.kind === "drive") bridge.navOpenDrive(target.ref)
        else openPath(target.path, target.line)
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
      markdownControls: false,
    }),
    [
      bridge,
      openPath,
      openSubagent,
      route.me,
      sessionId,
      theme.reduce_motion,
      tunnelDevice,
      tunnelManager,
    ]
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
      className="aa-mobile-embed-sheet bg-background text-foreground flex h-dvh w-full flex-col"
    >
      <SidePanel
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        sessionId={sessionId}
        cwd={sessionCwd}
        messages={[]}
        control={control}
        threadEnv={threadEnv}
        tabs={tabs}
        activeId={activeId}
        onActivate={setActiveId}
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
