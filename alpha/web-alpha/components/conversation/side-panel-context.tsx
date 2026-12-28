"use client"

/**
 * Scoped reactive state & stable-action contexts for Right SidePanel views (`sidepanel.view`),
 * built on `createScopedStoreContext`.
 *
 * Isolates high-frequency streaming fields (`messages`, `control`, `edits`) inside a single
 * `ObservableStore` so non-streaming views (`Files`, `FilePreview`, `Terminal`, `Browser`)
 * subscribe strictly to their own stable slices via `useSidePanelSlice(...)` and read
 * referentially-constant callbacks via `useSidePanelActions()`, triggering 0 re-renders during
 * live agent token streaming.
 */

import { useState } from "react"
import type { PageInfo } from "./panel-feature"
import { fileKey, type FolderRequest } from "@/lib/workbench/panel-files"
import { createScopedStoreContext } from "@/lib/kernel"
import type { ThreadEnv } from "@/components/conversation/env"
import type { DetailMode } from "@/components/conversation/steps"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SidePanelTunnelDevice } from "@/lib/plugins/slot-contracts"
import type { Control, Message } from "@/lib/types/v3"
import type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"
import type { DiffFile } from "@/lib/workbench/unified-diff"

export interface SidePanelSessionState {
  readonly tunnelManager: DeviceTunnelManager | null
  readonly device: SidePanelTunnelDevice | null
  readonly resolvedDeviceName?: string
  readonly sessionId: string
  readonly cwd?: string
  readonly cwdPending: boolean
  readonly messages: Message[]
  readonly control: Control | null
  readonly previews?: ReadonlyMap<string, PageInfo>
  readonly selectedPath?: string
  readonly folderRequest?: FolderRequest
  readonly edits: readonly DiffFile[]
  readonly threadEnv?: ThreadEnv
  readonly detail: DetailMode
  readonly tabs: readonly PanelTabSpec[]
  readonly activeTabId: string | null
  readonly canOpenBrowserUrl: boolean
}

export interface SidePanelSessionActions {
  readonly onFolder?: (path: string) => void
  readonly onPageInfo?: (path: string, info: PageInfo) => void
  readonly onActivateTab: (id: string) => void
  readonly onCloseTab: (id: string) => void
  readonly onOpenView: (kind: PanelViewKind) => void
  readonly onOpenPath: (path: string, line?: number) => void
  readonly onOpenSubagent: (subagentId: string, title?: string) => void
  readonly onOpenBrowserUrl: (url: string) => void
  readonly onBrowserMeta: (tabId: string, patch: { url?: string; title?: string }) => void
  readonly onTerminal: (tabId: string, terminalId: string | null) => void
  readonly onMissingCwd: (cwd: string) => void
}

/** Combined snapshot + actions shape returned by the compatibility `useSidePanelSession()` hook. */
export type SidePanelSessionContextValue = Omit<SidePanelSessionState, "canOpenBrowserUrl"> &
  Omit<SidePanelSessionActions, "onOpenBrowserUrl"> & {
    readonly onOpenBrowserUrl?: (url: string) => void
  }

const SidePanelSessionScoped = createScopedStoreContext<SidePanelSessionState, SidePanelSessionActions>(
  "SidePanelSession"
)

export const SidePanelSessionProvider = SidePanelSessionScoped.Provider
export const useCreateSidePanelScope = SidePanelSessionScoped.useCreateScope
export const useSidePanelActions = SidePanelSessionScoped.useActions
export const useSidePanelSlice = SidePanelSessionScoped.useSlice
export const useSidePanelStore = SidePanelSessionScoped.useStore

/**
 * Convenience hook returning the full session snapshot + actions.
 * Built-in views should prefer `useSidePanelSlice(...)` + `useSidePanelActions()` to avoid
 * re-rendering on streaming `messages` / `edits` updates.
 */
export function useSidePanelSession(): SidePanelSessionContextValue {
  const state = useSidePanelSlice()
  const actions = useSidePanelActions()
  return {
    tunnelManager: state.tunnelManager,
    device: state.device,
    resolvedDeviceName: state.resolvedDeviceName,
    sessionId: state.sessionId,
    cwd: state.cwd,
    cwdPending: state.cwdPending,
    messages: state.messages,
    control: state.control,
    edits: state.edits,
    threadEnv: state.threadEnv,
    detail: state.detail,
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    onActivateTab: actions.onActivateTab,
    onCloseTab: actions.onCloseTab,
    onOpenView: actions.onOpenView,
    onOpenPath: actions.onOpenPath,
    onOpenSubagent: actions.onOpenSubagent,
    onOpenBrowserUrl: state.canOpenBrowserUrl ? actions.onOpenBrowserUrl : undefined,
    onBrowserMeta: actions.onBrowserMeta,
    onTerminal: actions.onTerminal,
    onMissingCwd: actions.onMissingCwd,
  }
}

// Session-local metadata only. Covers and absolute directory requests never enter tab persistence.
export function usePanelLocations(
  deviceId: string | undefined,
  sessionId: string,
  cwd: string | undefined,
  tab: PanelTabSpec | null,
  open: SidePanelSessionActions["onOpenView"]
) {
  const key = JSON.stringify([deviceId, sessionId, cwd])
  const [state, set] = useState<{
    key: string
    previews: Map<string, PageInfo>
    selectedPath?: string
    folderRequest?: FolderRequest
  }>(() => ({ key, previews: new Map() }))
  const selectedPath = tab?.kind === "file" ? tab.path : undefined
  if (state.key !== key) set({ key, previews: new Map(), selectedPath })
  else if (selectedPath && selectedPath !== state.selectedPath) set({ ...state, selectedPath })
  return {
    state: { previews: state.previews, selectedPath: state.selectedPath, folderRequest: state.folderRequest },
    actions: {
      onFolder(path: string) {
        set((s) => ({ ...s, folderRequest: { path, nonce: (s.folderRequest?.nonce ?? 0) + 1 } }))
        open("files")
      },
      onPageInfo(path: string, info: PageInfo) {
        set((s) => {
          const id = fileKey(path, cwd)
          const old = s.previews.get(id)
          if (s.key !== key || (old?.title === info.title && old.cover === info.cover)) return s
          const previews = new Map(s.previews)
          previews.delete(id)
          previews.set(id, info)
          if (previews.size > 8) previews.delete(previews.keys().next().value!)
          return { ...s, previews }
        })
      },
    },
  }
}
