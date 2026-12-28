"use client"

/**
 * Built-in conversation Right SidePanel slot registrations (`sidepanel.view` &
 * `sidepanel.toolbar.actions`).
 *
 * Views read only their required state slice via `useSidePanelSlice(...)` and stable callbacks via
 * `useSidePanelActions()` while receiving only the 5 tab-level fields in `SidePanelViewSlotProps`.
 * Intentionally free of Desktop, Orches, and Vault imports so `AA_MOBILE_EMBED=1` shares the exact
 * same registrations cleanly.
 */

import { sameEditSummaries } from "@/lib/workbench/panel-files"
import type { DiffFile } from "@/lib/workbench/unified-diff"
import { memo, useCallback } from "react"
import {
  BotIcon,
  FileDiffIcon,
  FilesIcon,
  FileTextIcon,
  GlobeIcon,
  LayoutListIcon,
  PlusIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react"

import { PanelNewTab } from "@/components/conversation/panel-new-tab"
import { SideBrowserView } from "@/components/conversation/side-browser-view"
import { ChangesTab } from "@/components/conversation/side-panel-changes"
import {
  useSidePanelActions,
  useSidePanelSlice,
} from "@/components/conversation/side-panel-context"
import {
  ConversationTerminal,
  terminalStorageKey,
} from "@/components/conversation/side-panel-terminal"
import { SubagentPanelView } from "@/components/conversation/subagent-view"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import { FileBrowser, FilePreview } from "@/components/workbench/file-browser"
import { getDefaultSlotRegistry, type SlotRegistry } from "@/lib/kernel"
import { cn } from "@/lib/utils"
import type {
  SidePanelToolbarSlotProps,
  SidePanelViewSlotProps,
} from "./slot-contracts"

const BlankPanelSlotView = memo(function BlankPanelSlotView({ tab, active }: SidePanelViewSlotProps) {
  const s = useSidePanelSlice((st) => ({
    tunnelManager: st.tunnelManager,
    device: st.device,
    sessionId: st.sessionId,
    cwd: st.cwd,
    messages: st.messages,
    control: st.control,
    edits: st.edits,
    previews: st.previews,
    tabs: st.tabs,
    activeTabId: st.activeTabId,
    canOpenBrowserUrl: st.canOpenBrowserUrl,
  }))
  const actions = useSidePanelActions()
  return (
    <PanelNewTab
      tunnelManager={s.tunnelManager}
      device={s.device}
      sessionId={s.sessionId}
      cwd={s.cwd}
      messages={s.messages}
      control={s.control}
      edits={s.edits}
      previews={s.previews}
      tabs={s.tabs}
      activeTabId={s.activeTabId}
      currentTabId={tab.id}
      active={active}
      onActivateTab={actions.onActivateTab}
      onCloseTab={actions.onCloseTab}
      onOpen={actions.onOpenView}
      onOpenPath={actions.onOpenPath}
      onOpenSubagent={actions.onOpenSubagent}
      onOpenBrowserUrl={s.canOpenBrowserUrl ? actions.onOpenBrowserUrl : undefined}
    />
  )
})

const noEdits: readonly DiffFile[] = []

const FilesPanelSlotView = memo(function FilesPanelSlotView({ active, tabReloadNonce }: SidePanelViewSlotProps) {
  const s = useSidePanelSlice((st) => ({
    tunnelManager: st.tunnelManager,
    device: st.device,
    cwd: st.cwd,
    folderRequest: st.folderRequest,
    selectedPath: st.selectedPath,
  }))
  const edits = useSidePanelSlice((st) => (active ? st.edits : noEdits), sameEditSummaries)
  const actions = useSidePanelActions()
  return (
    <FileBrowser
      tunnelManager={s.tunnelManager}
      device={s.device}
      initialPath={s.cwd}
      editSummaries={edits}
      selectedPath={s.selectedPath}
      folderRequest={s.folderRequest}
      active={active}
      reloadNonce={tabReloadNonce}
      onOpenFile={actions.onOpenPath}
      onMissingInitialPath={actions.onMissingCwd}
      layout="stack"
      flush
      className="min-h-0 flex-1"
    />
  )
})

const DiffPanelSlotView = memo(function DiffPanelSlotView({
  active,
  tabReloadNonce,
}: SidePanelViewSlotProps) {
  const s = useSidePanelSlice((st) => ({
    tunnelManager: st.tunnelManager,
    device: st.device,
    cwd: st.cwd,
    messages: st.messages,
    sessionStatus: st.control?.state,
  }))
  const actions = useSidePanelActions()
  return (
    <ChangesTab
      tunnelManager={s.tunnelManager}
      device={s.device}
      cwd={s.cwd}
      messages={s.messages}
      sessionStatus={s.sessionStatus}
      active={active}
      reloadNonce={tabReloadNonce}
      onOpenPath={actions.onOpenPath}
      onMissingCwd={actions.onMissingCwd}
    />
  )
})

const TerminalPanelSlotView = memo(function TerminalPanelSlotView({
  tab,
  active,
}: SidePanelViewSlotProps) {
  const s = useSidePanelSlice((st) => ({
    tunnelManager: st.tunnelManager,
    device: st.device,
    sessionId: st.sessionId,
    cwd: st.cwd,
  }))
  const actions = useSidePanelActions()
  const handleTerminal = useCallback(
    (terminalId: string | null) => actions.onTerminal(tab.id, terminalId),
    [actions, tab.id],
  )
  return (
    <ConversationTerminal
      tunnelManager={s.tunnelManager}
      device={s.device}
      sessionId={s.sessionId}
      cwd={s.cwd}
      tabId={tab.id}
      active={active}
      terminalId={tab.terminalId}
      onTerminal={handleTerminal}
      onMissingCwd={actions.onMissingCwd}
      storageKey={terminalStorageKey(s.device?.id ?? "", s.sessionId, tab.id)}
      legacyKey={terminalStorageKey(s.device?.id ?? "", s.sessionId)}
    />
  )
})

const FilePreviewPanelSlotView = memo(function FilePreviewPanelSlotView({
  tab,
  active,
  activeFileEditVersion,
  tabReloadNonce,
}: SidePanelViewSlotProps) {
  const s = useSidePanelSlice((st) => ({
    tunnelManager: st.tunnelManager,
    device: st.device,
    cwd: st.cwd,
    cwdPending: st.cwdPending,
    threadEnv: st.threadEnv,
  }))
  const actions = useSidePanelActions()
  return (
    <FilePreview
      tunnelManager={s.tunnelManager}
      device={s.device}
      path={tab.path ?? s.cwd ?? ""}
      cwd={s.cwd}
      cwdPending={s.cwdPending}
      onPageInfo={actions.onPageInfo}
      onFolder={actions.onFolder}
      active={active}
      targetLine={tab.line}
      lineNonce={tab.lineNonce}
      changeVersion={active ? activeFileEditVersion : 0}
      reloadNonce={tabReloadNonce}
      onOpenPath={actions.onOpenPath}
      threadEnv={s.threadEnv}
      flush
      className="min-h-0 flex-1"
    />
  )
})

const SubagentPanelSlotView = memo(function SubagentPanelSlotView({
  tab,
  active,
  tabReloadNonce,
}: SidePanelViewSlotProps) {
  const s = useSidePanelSlice((st) => ({
    tunnelManager: st.tunnelManager,
    device: st.device,
    sessionId: st.sessionId,
    messages: st.messages,
    threadEnv: st.threadEnv,
    detail: st.detail,
  }))
  if (!tab.subagentId) return null
  return (
    <SubagentPanelView
      tunnelManager={s.tunnelManager}
      device={s.device}
      sessionId={s.sessionId}
      subagentId={tab.subagentId}
      title={tab.title}
      messages={s.messages}
      threadEnv={s.threadEnv}
      detail={s.detail}
      active={active}
      reloadNonce={tabReloadNonce}
      className="min-h-0 flex-1"
    />
  )
})

const BrowserPanelSlotView = memo(function BrowserPanelSlotView(props: SidePanelViewSlotProps) {
  const { tab, active, browserReloadNonce } = props
  const s = useSidePanelSlice((st) => ({
    tunnelManager: st.tunnelManager,
    device: st.device,
    resolvedDeviceName: st.resolvedDeviceName,
    cwd: active && !tab.url ? st.cwd : undefined,
    sessionId: st.sessionId,
    previews: active && !tab.url ? st.previews : undefined,
  }))
  const actions = useSidePanelActions()
  const handleMetaChange = useCallback(
    (patch: { url?: string; title?: string }) => actions.onBrowserMeta(tab.id, patch),
    [actions, tab.id]
  )
  // Local HTML uses a sandbox, never file:// in the native browser. Keep its file key for dedup and reload.
  if (tab.kind === "file") return <FilePreviewPanelSlotView {...props} />
  return (
    <SideBrowserView
      key={s.device?.id}
      cwd={s.cwd}
      sessionId={s.sessionId}
      previews={s.previews}
      onOpenPath={actions.onOpenPath}
      tabId={tab.id}
      initialUrl={tab.url}
      active={active}
      reloadNonce={browserReloadNonce}
      tunnelManager={s.tunnelManager}
      device={s.device}
      deviceName={s.resolvedDeviceName}
      onMetaChange={handleMetaChange}
      onOpenNewTab={actions.onOpenBrowserUrl}
      className="min-h-0 flex-1"
    />
  )
})

export function DefaultSidePanelToolbarActions({
  onNewTab,
  onClose,
  clearWinTitlebar,
  hideTopControls,
}: SidePanelToolbarSlotProps) {
  const { t } = useI18n()
  if (hideTopControls) return null
  return (
    <>
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 right-0 z-10 w-24 bg-gradient-to-l from-background from-15% via-background/30 via-50% to-transparent",
          clearWinTitlebar && "desktop-win-tablist-fade-end",
        )}
      />
      <GlassPillGroup
        aria-label={t("conv.togglePanel")}
        className={cn(
          "absolute top-1/2 right-3 z-20 -translate-y-1/2",
          clearWinTitlebar && "desktop-win-floating-end",
        )}
      >
        <Button variant="ghost" size="icon-sm" aria-label={t("panel.addTab")} onClick={onNewTab}>
          <PlusIcon className="size-4" />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={t("panel.close")} onClick={onClose}>
          <XIcon className="size-4" />
        </Button>
      </GlassPillGroup>
    </>
  )
}

export function registerBuiltinSidePanelSlots(registry: SlotRegistry): void {
  registry.register(
    {
      name: "sidepanel.view",
      key: "blank",
      order: 0,
      meta: {
        icon: LayoutListIcon,
        labelKey: "panel.newTab",
        capsuleTopClass: "top-2",
        useContentVisibilityWhenHidden: true,
      },
    },
    BlankPanelSlotView,
  )
  registry.register(
    {
      name: "sidepanel.view",
      key: "files",
      order: 10,
      meta: {
        icon: FilesIcon,
        labelKey: "panel.files",
        capsuleTopClass: "top-12",
        useContentVisibilityWhenHidden: true,
        showInNewTab: true,
      },
    },
    FilesPanelSlotView,
  )
  registry.register(
    {
      name: "sidepanel.view",
      key: "diff",
      order: 20,
      meta: {
        icon: FileDiffIcon,
        labelKey: "panel.diff",
        capsuleTopClass: "top-2",
        useContentVisibilityWhenHidden: true,
        showInNewTab: true,
      },
    },
    DiffPanelSlotView,
  )
  registry.register(
    {
      name: "sidepanel.view",
      key: "terminal",
      order: 30,
      meta: {
        icon: SquareTerminalIcon,
        labelKey: "panel.terminal",
        capsuleTopClass: "top-2",
        useContentVisibilityWhenHidden: false,
        showInNewTab: true,
      },
    },
    TerminalPanelSlotView,
  )
  registry.register(
    {
      name: "sidepanel.view",
      key: "browser",
      order: 40,
      meta: {
        icon: GlobeIcon,
        labelKey: "panel.browser",
        capsuleTopClass: "top-14",
        useContentVisibilityWhenHidden: false,
        showInNewTab: true,
      },
    },
    BrowserPanelSlotView,
  )
  registry.register(
    {
      name: "sidepanel.view",
      key: "file",
      order: 50,
      meta: {
        icon: FileTextIcon,
        labelKey: "panel.files",
        capsuleTopClass: "top-[3.25rem]",
        useContentVisibilityWhenHidden: true,
      },
    },
    FilePreviewPanelSlotView,
  )
  registry.register(
    {
      name: "sidepanel.view",
      key: "subagent",
      order: 60,
      meta: {
        icon: BotIcon,
        labelKey: "conv.subagentFallback",
        capsuleTopClass: "top-16",
        useContentVisibilityWhenHidden: true,
      },
    },
    SubagentPanelSlotView,
  )
  registry.register(
    {
      name: "sidepanel.toolbar.actions",
      id: "default-web",
      priority: 100,
    },
    DefaultSidePanelToolbarActions,
  )
}

let defaultSidePanelSlotsRegistered = false

/** Ensures standalone renders of `panelStatusCapsuleClass(...)` without a registry have built-in metadata. */
export function ensureDefaultSidePanelSlots(): void {
  if (defaultSidePanelSlotsRegistered) return
  defaultSidePanelSlotsRegistered = true
  registerBuiltinSidePanelSlots(getDefaultSlotRegistry())
}
