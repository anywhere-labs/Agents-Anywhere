"use client"

/**
 * Shared session-level context for Right SidePanel views (`sidepanel.view`).
 *
 * Keeps `SidePanelViewSlotProps` ultra-slim (5 tab-level fields) so built-in and plugin-provided
 * panel views consume session state and navigation callbacks directly without a 27-field props bag.
 */

import { createContext, useContext, type ReactNode } from "react"

import type { ThreadEnv } from "@/components/conversation/env"
import type { SideQuestionPanelProps } from "@/components/conversation/side-question-panel"
import type { DetailMode } from "@/components/conversation/steps"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SidePanelTunnelDevice } from "@/lib/plugins/slot-contracts"
import type { Control, Message } from "@/lib/types/v3"
import type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"
import type { DiffFile } from "@/lib/workbench/unified-diff"

export interface SidePanelSessionContextValue {
  readonly tunnelManager: DeviceTunnelManager | null
  readonly device: SidePanelTunnelDevice | null
  readonly resolvedDeviceName?: string
  readonly sessionId: string
  readonly cwd?: string
  readonly cwdPending: boolean
  readonly messages: Message[]
  readonly control: Control | null
  readonly edits: readonly DiffFile[]
  readonly threadEnv?: ThreadEnv
  readonly detail: DetailMode
  readonly tabs: readonly PanelTabSpec[]
  readonly activeTabId: string | null
  readonly onActivateTab: (id: string) => void
  readonly onCloseTab: (id: string) => void
  readonly onOpenView: (kind: PanelViewKind) => void
  readonly onOpenPath: (path: string, line?: number) => void
  readonly onOpenSubagent: (subagentId: string, title?: string) => void
  readonly onOpenBrowserUrl?: (url: string) => void
  readonly onBrowserMeta?: (tabId: string, patch: { url?: string; title?: string }) => void
  readonly onTerminal: (tabId: string, terminalId: string | null) => void
  readonly onMissingCwd?: (cwd: string) => void
  /** The conversation's side questions (`/btw`), shown in the `btw` tab. */
  readonly sideQuestions?: SideQuestionPanelProps
}

const SidePanelSessionContext = createContext<SidePanelSessionContextValue | null>(null)

export function SidePanelSessionProvider({
  value,
  children,
}: {
  readonly value: SidePanelSessionContextValue
  readonly children: ReactNode
}) {
  return (
    <SidePanelSessionContext.Provider value={value}>
      {children}
    </SidePanelSessionContext.Provider>
  )
}

export function useSidePanelSession(): SidePanelSessionContextValue {
  const ctx = useContext(SidePanelSessionContext)
  if (!ctx) {
    throw new Error("useSidePanelSession must be used inside SidePanelSessionProvider")
  }
  return ctx
}
