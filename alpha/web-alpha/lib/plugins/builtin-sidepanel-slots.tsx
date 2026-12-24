"use client"

/**
 * Built-in conversation Right SidePanel slot registrations (`sidepanel.view` &
 * `sidepanel.toolbar.actions`).
 *
 * Intentionally free of Desktop, Orches, and Vault imports so `AA_MOBILE_EMBED=1` shares the
 * exact same slot registrations without bloating the mobile WebView bundle.
 */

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

function BlankPanelSlotView({
  tab,
  active,
  tunnelManager,
  device,
  sessionId,
  cwd,
  messages,
  control,
  edits,
  tabs,
  activeTabId,
  onActivateTab,
  onCloseTab,
  onOpenView,
  onOpenPath,
  onOpenSubagent,
  onOpenBrowserUrl,
}: SidePanelViewSlotProps) {
  return (
    <PanelNewTab
      tunnelManager={tunnelManager}
      device={device}
      sessionId={sessionId}
      cwd={cwd}
      messages={messages}
      control={control}
      edits={edits}
      tabs={tabs}
      activeTabId={activeTabId}
      currentTabId={tab.id}
      active={active}
      onActivateTab={onActivateTab}
      onCloseTab={onCloseTab}
      onOpen={onOpenView}
      onOpenPath={onOpenPath}
      onOpenSubagent={onOpenSubagent}
      onOpenBrowserUrl={onOpenBrowserUrl}
    />
  )
}

function FilesPanelSlotView({
  active,
  tunnelManager,
  device,
  cwd,
  tabReloadNonce,
  onOpenPath,
  onMissingCwd,
}: SidePanelViewSlotProps) {
  return (
    <FileBrowser
      tunnelManager={tunnelManager}
      device={device}
      initialPath={cwd}
      active={active}
      reloadNonce={tabReloadNonce}
      onOpenFile={onOpenPath}
      onMissingInitialPath={onMissingCwd}
      layout="stack"
      flush
      className="min-h-0 flex-1"
    />
  )
}

function DiffPanelSlotView({
  active,
  tunnelManager,
  device,
  cwd,
  messages,
  control,
  tabReloadNonce,
  onOpenPath,
  onMissingCwd,
}: SidePanelViewSlotProps) {
  return (
    <ChangesTab
      tunnelManager={tunnelManager}
      device={device}
      cwd={cwd}
      messages={messages}
      sessionStatus={control?.state}
      active={active}
      reloadNonce={tabReloadNonce}
      onOpenPath={onOpenPath}
      onMissingCwd={onMissingCwd}
    />
  )
}

function TerminalPanelSlotView({
  tab,
  active,
  tunnelManager,
  device,
  sessionId,
  cwd,
  onTerminal,
  onMissingCwd,
}: SidePanelViewSlotProps) {
  return (
    <ConversationTerminal
      tunnelManager={tunnelManager}
      device={device}
      sessionId={sessionId}
      cwd={cwd}
      tabId={tab.id}
      active={active}
      terminalId={tab.terminalId}
      onTerminal={(terminalId) => onTerminal(tab.id, terminalId)}
      onMissingCwd={onMissingCwd}
      storageKey={terminalStorageKey(device?.id ?? "", sessionId, tab.id)}
      legacyKey={terminalStorageKey(device?.id ?? "", sessionId)}
    />
  )
}

function FilePreviewPanelSlotView({
  tab,
  active,
  tunnelManager,
  device,
  cwd,
  cwdPending,
  activeFileEditVersion,
  tabReloadNonce,
  onOpenPath,
  threadEnv,
}: SidePanelViewSlotProps) {
  return (
    <FilePreview
      tunnelManager={tunnelManager}
      device={device}
      path={tab.path ?? cwd ?? ""}
      cwd={cwd}
      cwdPending={cwdPending}
      active={active}
      targetLine={tab.line}
      lineNonce={tab.lineNonce}
      changeVersion={active ? activeFileEditVersion : 0}
      reloadNonce={tabReloadNonce}
      onOpenPath={onOpenPath}
      threadEnv={threadEnv}
      flush
      className="min-h-0 flex-1"
    />
  )
}

function SubagentPanelSlotView({
  tab,
  active,
  tunnelManager,
  device,
  sessionId,
  messages,
  threadEnv,
  detail,
  tabReloadNonce,
}: SidePanelViewSlotProps) {
  if (!tab.subagentId) return null
  return (
    <SubagentPanelView
      tunnelManager={tunnelManager}
      device={device}
      sessionId={sessionId}
      subagentId={tab.subagentId}
      title={tab.title}
      messages={messages}
      threadEnv={threadEnv}
      detail={detail}
      active={active}
      reloadNonce={tabReloadNonce}
      className="min-h-0 flex-1"
    />
  )
}

function BrowserPanelSlotView({
  tab,
  active,
  tunnelManager,
  device,
  resolvedDeviceName,
  browserReloadNonce,
  onBrowserMeta,
  onOpenBrowserUrl,
}: SidePanelViewSlotProps) {
  return (
    <SideBrowserView
      tabId={tab.id}
      initialUrl={tab.url}
      active={active}
      reloadNonce={browserReloadNonce}
      tunnelManager={tunnelManager}
      device={device}
      deviceName={resolvedDeviceName}
      onMetaChange={(patch) => onBrowserMeta?.(tab.id, patch)}
      onOpenNewTab={(url) => onOpenBrowserUrl?.(url)}
      className="min-h-0 flex-1"
    />
  )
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

/** Ensures standalone renders of `<SidePanel>` outside `<WebKernelProvider>` (e.g. unit tests) have built-in views. */
export function ensureDefaultSidePanelSlots(): void {
  if (defaultSidePanelSlotsRegistered) return
  defaultSidePanelSlotsRegistered = true
  registerBuiltinSidePanelSlots(getDefaultSlotRegistry())
}
