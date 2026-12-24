/**
 * Central compile-time `SlotMap` declarations across the 5 Agents Anywhere Web Slot domains:
 *   1. `shell.*`        — Workbench shell global overlays & host dialogs
 *   2. `sidebar.*`      — Left sidebar drill panes, footer indicators & offline actions
 *   3. `sidepanel.*`    — Right conversation side-panel views (with tab metadata), toolbar & new-tab cards
 *   4. `settings.*`     — Settings dialog appearance/general/advanced host rows & groups
 *   5. `conversation.*` — Conversation timeline step renderers (`keyed`) & tool cards (`chain`)
 */

import type { ReactNode } from "react"
import type { LucideIcon } from "lucide-react"

import type { ThreadEnv } from "@/components/conversation/env"
import type { DetailMode, StepContext } from "@/components/conversation/steps"
import type { Step } from "@/components/conversation/turns"
import type { MessageKey } from "@/lib/i18n"
import type { SlotDefinition } from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { Control, DeviceRecord, Message, ToolPart } from "@/lib/types/v3"
import type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"
import type { DiffFile } from "@/lib/workbench/unified-diff"

// ── 1. Shell Overlays ────────────────────────────────────────────────────────────────────────────────────────────

export interface ShellOverlaysSlotProps {
  readonly onboardingOpen: boolean
  readonly signInOpen: boolean
  readonly settingsOpen: boolean
  readonly onboardingConfiguredIdentity: boolean
  readonly addLanDeviceOpen: boolean
  readonly onAddLanDeviceOpenChange: (open: boolean) => void
}

// ── 2. Left Sidebar ──────────────────────────────────────────────────────────────────────────────────────────────

export type SidebarDrillKind = "admin" | "orches" | "device"

export type SidebarDrillTarget =
  | { readonly kind: "device"; readonly id: string }
  | { readonly kind: "orches" }
  | { readonly kind: "admin" }

export interface SidebarDrillPaneSlotProps {
  readonly target: SidebarDrillTarget
  readonly pathname: string
  readonly onAdminRoute: boolean
  readonly closeDrill: (shouldGoHome: boolean) => void
  readonly closeOnMobile: () => void
  readonly renderOrchesDetail: () => ReactNode
  readonly renderDeviceDetail: (deviceId: string) => ReactNode
}

export interface SidebarFooterIndicatorSlotProps {
  readonly className?: string
}

export interface SidebarFooterOfflineBannerSlotProps {
  readonly closeOnMobile: () => void
  readonly openSignIn: () => void
}

export interface SidebarFooterOfflineActionsSlotProps {
  readonly localDeviceId: string | null
  readonly closeOnMobile: () => void
  readonly navigate: (href: string) => void
}

// ── 3. Right SidePanel ───────────────────────────────────────────────────────────────────────────────────────────

export type SidePanelTunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export interface SidePanelViewSlotMeta {
  readonly icon: LucideIcon
  readonly labelKey: MessageKey
  /** Top offset class for `ScopedStatusCapsule` so pills clear flush view headers. */
  readonly capsuleTopClass: string
  /** Whether hidden mounted tabs apply `[content-visibility:hidden]` for rendering savings. */
  readonly useContentVisibilityWhenHidden?: boolean
  /** Whether this view appears as a launch card on `PanelNewTab`. */
  readonly showInNewTab?: boolean
}

export interface SidePanelViewSlotProps {
  readonly tab: PanelTabSpec
  readonly active: boolean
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
  readonly activeFileEditVersion: number
  readonly tabReloadNonce: number
  readonly browserReloadNonce: number
  readonly onActivateTab: (id: string) => void
  readonly onCloseTab: (id: string) => void
  readonly onOpenView: (kind: PanelViewKind) => void
  readonly onOpenPath: (path: string, line?: number) => void
  readonly onOpenSubagent: (subagentId: string, title?: string) => void
  readonly onOpenBrowserUrl?: (url: string) => void
  readonly onBrowserMeta?: (tabId: string, patch: { url?: string; title?: string }) => void
  readonly onTerminal: (tabId: string, terminalId: string | null) => void
  readonly onMissingCwd?: (cwd: string) => void
}

export interface SidePanelToolbarSlotProps {
  readonly onNewTab: () => void
  readonly onClose: () => void
  readonly clearWinTitlebar: boolean
  readonly hideTopControls: boolean
}

// ── 4. Settings ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface SettingsOnCloseProps {
  readonly onClose: () => void
}

export interface SettingsAdvancedInterfaceRowProps {
  readonly onClose: () => void
  readonly openOnboarding: () => void
}

// ── 5. Conversation Timeline ─────────────────────────────────────────────────────────────────────────────────────

export type ConversationStepKind = "thinking" | "plan" | "subagent" | "tool"

export interface ConversationStepSlotProps {
  readonly step: Step
  readonly ctx: StepContext
}

export interface ConversationToolCardSlotProps {
  readonly part: ToolPart
  readonly messageId: string
  readonly step: Step
  readonly ctx: StepContext
}

// ── SlotMap Declaration Merge ────────────────────────────────────────────────────────────────────────────────────

declare module "@/lib/kernel/slots/types" {
  interface SlotMap {
    // 1. Shell
    "shell.overlays": SlotDefinition<"list", ShellOverlaysSlotProps>

    // 2. Left Sidebar
    "sidebar.footer.indicator": SlotDefinition<"list", SidebarFooterIndicatorSlotProps>
    "sidebar.footer.offline.banner": SlotDefinition<"list", SidebarFooterOfflineBannerSlotProps>
    "sidebar.footer.offline.actions": SlotDefinition<"list", SidebarFooterOfflineActionsSlotProps>
    "sidebar.drill.pane": SlotDefinition<
      "keyed",
      SidebarDrillPaneSlotProps,
      Record<string, never>,
      SidebarDrillKind
    >

    // 3. Right SidePanel
    "sidepanel.view": SlotDefinition<
      "keyed",
      SidePanelViewSlotProps,
      SidePanelViewSlotMeta,
      PanelViewKind
    >
    "sidepanel.toolbar.actions": SlotDefinition<"single", SidePanelToolbarSlotProps>

    // 4. Settings
    "settings.general.appearance.rows": SlotDefinition<"list">
    "settings.general.groups": SlotDefinition<"list", SettingsOnCloseProps>
    "settings.advanced.interface.rows": SlotDefinition<"list", SettingsAdvancedInterfaceRowProps>
    "settings.advanced.reset.rows": SlotDefinition<"list">

    // 5. Conversation Timeline
    "conversation.step": SlotDefinition<
      "keyed",
      ConversationStepSlotProps,
      Record<string, never>,
      ConversationStepKind
    >
    "conversation.tool.card": SlotDefinition<
      "chain",
      ConversationToolCardSlotProps,
      Record<string, never>,
      string,
      unknown
    >
  }
}
