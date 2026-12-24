/**
 * Central compile-time `SlotMap` declarations across the 5 Agents Anywhere Web Slot domains:
 *   1. `shell.*`        — Workbench shell global overlays & host dialogs
 *   2. `sidebar.*`      — Left sidebar top nav, drill panes (with declarative routing), items & footer
 *   3. `sidepanel.*`    — Right conversation side-panel views (with tab metadata) & toolbar
 *   4. `settings.*`     — Settings dialog appearance/general/advanced host rows & groups
 *   5. `conversation.*` — Conversation timeline step renderers (`keyed`) & tool cards (`chain`)
 *
 * Contract discipline (machine-enforced by `tests/architecture-guard.test.ts`):
 * - Pure TypeScript types only (zero runtime component imports or React Hooks).
 * - Every `*SlotProps` interface stays <= 8 fields; shared shell/session state lives in dedicated
 *   lightweight contexts (`SidePanelSessionContext`, `SidebarContext`) or `ObservableStore`.
 * - Zero `render*` callback pass-through closures — slot entries own their own rendering.
 */

import type { LucideIcon } from "lucide-react"

import type { StepContext } from "@/components/conversation/steps"
import type { Step } from "@/components/conversation/turns"
import type { MessageKey } from "@/lib/i18n"
import type { SlotDefinition } from "@/lib/kernel"
import type { DeviceRecord, SessionSummary, ToolPart } from "@/lib/types/v3"
import type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"
import type { CrossDeviceProjectGroup } from "@/lib/workbench/tree"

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

/** Open-set drill pane identifier (built-ins: `"admin"`, `"orches"`, `"device"`, plus plugins). */
export type SidebarDrillKind = string

export interface SidebarDrillTarget {
  readonly kind: SidebarDrillKind
  readonly id?: string
}

export interface SidebarDrillRouteContext {
  readonly pathname: string
  readonly prevTarget: SidebarDrillTarget | null
  readonly isAdmin: boolean
  readonly onAdminRoute: boolean
  readonly orchesAssistantEnabled: boolean
  readonly assistantPrimary: boolean
  readonly devices: readonly DeviceRecord[]
  readonly isIsolatedDrill: (dev: DeviceRecord) => boolean
}

export interface SidebarDrillPaneSlotMeta {
  /** Declarative route matcher evaluated in ascending `order` to derive the active drill target. */
  readonly matchRoute: (ctx: SidebarDrillRouteContext) => SidebarDrillTarget | null
  /** Availability predicate; returning `false` automatically closes a stale drill target. */
  readonly isAvailable: (target: SidebarDrillTarget, ctx: SidebarDrillRouteContext) => boolean
}

export interface SidebarDrillPaneSlotProps {
  readonly target: SidebarDrillTarget
  readonly pathname: string
  readonly closeDrill: (shouldGoHome: boolean) => void
  readonly closeOnMobile: () => void
}

export interface SidebarNavTopSlotProps {
  readonly pathname: string
  readonly assistantPrimary: boolean
  readonly closeOnMobile: () => void
}

export interface SidebarSessionOrderContext {
  readonly projectKey: string
  readonly list: SessionSummary[]
  readonly index: number
  readonly online: boolean
}

export type SidebarItemEntry =
  | {
      readonly kind: "session"
      readonly session: SessionSummary
      readonly showAge?: boolean
      readonly orderCtx?: SidebarSessionOrderContext
      readonly hideDeviceDot?: boolean
    }
  | {
      readonly kind: "project"
      readonly project: CrossDeviceProjectGroup
      readonly sectionList: readonly CrossDeviceProjectGroup[]
      readonly hideDeviceName?: boolean
    }
  | {
      readonly kind: "device"
      readonly device: DeviceRecord
      readonly index: number
      readonly assistantMode: boolean
    }

export interface SidebarItemSlotProps {
  readonly item: SidebarItemEntry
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

/** Tab-level props passed to every `sidepanel.view` slot; session state comes from `useSidePanelSession()`. */
export interface SidePanelViewSlotProps {
  readonly tab: PanelTabSpec
  readonly active: boolean
  readonly tabReloadNonce: number
  readonly browserReloadNonce: number
  readonly activeFileEditVersion: number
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
    "sidebar.nav.top": SlotDefinition<"list", SidebarNavTopSlotProps>
    "sidebar.item": SlotDefinition<
      "keyed",
      SidebarItemSlotProps,
      Record<string, never>,
      string
    >
    "sidebar.footer.indicator": SlotDefinition<"list", SidebarFooterIndicatorSlotProps>
    "sidebar.footer.offline.banner": SlotDefinition<"list", SidebarFooterOfflineBannerSlotProps>
    "sidebar.footer.offline.actions": SlotDefinition<"list", SidebarFooterOfflineActionsSlotProps>
    "sidebar.drill.pane": SlotDefinition<
      "keyed",
      SidebarDrillPaneSlotProps,
      SidebarDrillPaneSlotMeta,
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
