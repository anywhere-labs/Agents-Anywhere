"use client"

/**
 * Built-in conversation Right SidePanel slot registrations (`sidepanel.view` &
 * `sidepanel.toolbar.actions`).
 *
 * Views read shared session state & actions from `useSidePanelSession()` while receiving only
 * the 5 tab-level fields in `SidePanelViewSlotProps`. Intentionally free of Desktop, Orches,
 * and Vault imports so `AA_MOBILE_EMBED=1` shares the exact same registrations cleanly.
 */

import {
  BotIcon,
  FileDiffIcon,
  FilesIcon,
  FileTextIcon,
  GlobeIcon,
  LayoutListIcon,
  MessageCircleQuestionMarkIcon,
  PlusIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react"

import { PanelNewTab } from "@/components/conversation/panel-new-tab"
import { SideBrowserView } from "@/components/conversation/side-browser-view"
import { ChangesTab } from "@/components/conversation/side-panel-changes"
import { useSidePanelSession } from "@/components/conversation/side-panel-context"
import {
  ConversationTerminal,
  terminalStorageKey,
} from "@/components/conversation/side-panel-terminal"
import { SideQuestionPanel } from "@/components/conversation/side-question-panel"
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

function BlankPanelSlotView({ tab, active }: SidePanelViewSlotProps) {
  const s = useSidePanelSession()
  return (
    <PanelNewTab
      tunnelManager={s.tunnelManager}
      device={s.device}
      sessionId={s.sessionId}
      cwd={s.cwd}
      messages={s.messages}
      control={s.control}
      edits={s.edits}
      tabs={s.tabs}
      activeTabId={s.activeTabId}
      currentTabId={tab.id}
      active={active}
      onActivateTab={s.onActivateTab}
      onCloseTab={s.onCloseTab}
      onOpen={s.onOpenView}
      onOpenPath={s.onOpenPath}
      onOpenSubagent={s.onOpenSubagent}
      onOpenBrowserUrl={s.onOpenBrowserUrl}
      sideQuestions={Boolean(s.sideQuestions?.available)}
    />
  )
}

function FilesPanelSlotView({ active, tabReloadNonce }: SidePanelViewSlotProps) {
  const s = useSidePanelSession()
  return (
    <FileBrowser
      tunnelManager={s.tunnelManager}
      device={s.device}
      initialPath={s.cwd}
      active={active}
      reloadNonce={tabReloadNonce}
      onOpenFile={s.onOpenPath}
      onMissingInitialPath={s.onMissingCwd}
      layout="stack"
      flush
      className="min-h-0 flex-1"
    />
  )
}

function DiffPanelSlotView({ active, tabReloadNonce }: SidePanelViewSlotProps) {
  const s = useSidePanelSession()
  return (
    <ChangesTab
      tunnelManager={s.tunnelManager}
      device={s.device}
      cwd={s.cwd}
      messages={s.messages}
      sessionStatus={s.control?.state}
      active={active}
      reloadNonce={tabReloadNonce}
      onOpenPath={s.onOpenPath}
      onMissingCwd={s.onMissingCwd}
    />
  )
}

function TerminalPanelSlotView({ tab, active }: SidePanelViewSlotProps) {
  const s = useSidePanelSession()
  return (
    <ConversationTerminal
      tunnelManager={s.tunnelManager}
      device={s.device}
      sessionId={s.sessionId}
      cwd={s.cwd}
      tabId={tab.id}
      active={active}
      terminalId={tab.terminalId}
      onTerminal={(terminalId) => s.onTerminal(tab.id, terminalId)}
      onMissingCwd={s.onMissingCwd}
      storageKey={terminalStorageKey(s.device?.id ?? "", s.sessionId, tab.id)}
      legacyKey={terminalStorageKey(s.device?.id ?? "", s.sessionId)}
    />
  )
}

function FilePreviewPanelSlotView({
  tab,
  active,
  activeFileEditVersion,
  tabReloadNonce,
}: SidePanelViewSlotProps) {
  const s = useSidePanelSession()
  return (
    <FilePreview
      tunnelManager={s.tunnelManager}
      device={s.device}
      path={tab.path ?? s.cwd ?? ""}
      cwd={s.cwd}
      cwdPending={s.cwdPending}
      active={active}
      targetLine={tab.line}
      lineNonce={tab.lineNonce}
      changeVersion={active ? activeFileEditVersion : 0}
      reloadNonce={tabReloadNonce}
      onOpenPath={s.onOpenPath}
      threadEnv={s.threadEnv}
      flush
      className="min-h-0 flex-1"
    />
  )
}

function SubagentPanelSlotView({ tab, active, tabReloadNonce }: SidePanelViewSlotProps) {
  const s = useSidePanelSession()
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
}

function BrowserPanelSlotView({ tab, active, browserReloadNonce }: SidePanelViewSlotProps) {
  const s = useSidePanelSession()
  return (
    <SideBrowserView
      tabId={tab.id}
      initialUrl={tab.url}
      active={active}
      reloadNonce={browserReloadNonce}
      tunnelManager={s.tunnelManager}
      device={s.device}
      deviceName={s.resolvedDeviceName}
      onMetaChange={(patch) => s.onBrowserMeta?.(tab.id, patch)}
      onOpenNewTab={(url) => s.onOpenBrowserUrl?.(url)}
      className="min-h-0 flex-1"
    />
  )
}

function SideQuestionsPanelSlotView() {
  const { sideQuestions } = useSidePanelSession()
  return sideQuestions ? <SideQuestionPanel {...sideQuestions} className="min-h-0 flex-1" /> : null
}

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
      key: "btw",
      order: 45,
      meta: {
        icon: MessageCircleQuestionMarkIcon,
        labelKey: "panel.btw",
        capsuleTopClass: "top-2",
        useContentVisibilityWhenHidden: true,
        showInNewTab: true,
      },
    },
    SideQuestionsPanelSlotView,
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
