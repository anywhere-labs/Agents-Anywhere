"use client"

/**
 * Shared lightweight shell context for Left Sidebar Slot plugins (`sidebar.drill.pane`,
 * `sidebar.nav.top`, `sidebar.item`).
 *
 * Allows drill panes, top-nav entries, and item rows to stay self-contained with ultra-slim
 * Slot `OwnerProps` (1-4 fields) and zero `render*` callback pass-through closures.
 */

import { createContext, useContext, type Dispatch, type ReactNode, type SetStateAction } from "react"

import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"
import type { DropTarget } from "@/lib/workbench/drag-reorder"
import type { WorkbenchLocalPrefs } from "@/lib/workbench/local-prefs"
import type { CrossDeviceProjectGroup, SortMode } from "@/lib/workbench/tree"

export type SidebarDragState =
  | { readonly kind: "device"; readonly deviceId: string }
  | {
      readonly kind: "project"
      readonly deviceId: string
      readonly projectKey: string
      readonly projectId?: string
      readonly cwd: string
      readonly name: string
    }
  | {
      readonly kind: "session"
      readonly deviceId: string
      readonly projectKey: string
      readonly sessionId: string
    }

export type SidebarPrefsSetter = (
  patch: Partial<WorkbenchLocalPrefs> | ((prev: WorkbenchLocalPrefs) => Partial<WorkbenchLocalPrefs>),
) => void

export interface SidebarContextValue {
  readonly pathname: string
  readonly isMobile: boolean
  readonly activeSessionKey: string | null
  readonly routeDeviceId: string | null
  readonly onOrchesRoute: boolean
  readonly orchesEnabled: boolean
  readonly orchesAssistantEnabled: boolean
  readonly assistantPrimary: boolean
  readonly driveEnabled: boolean
  readonly activeDriveTransfers: number
  readonly showMobileConnect: boolean
  readonly pins: ReadonlySet<string>
  readonly deviceSortModes: Readonly<Record<string, SortMode>>
  readonly expandedProjects: ReadonlySet<string>
  readonly expandedSessionProjects: Readonly<Record<string, boolean>>
  readonly openProjectMenuKey: string | null
  readonly duplicateProjectNames: ReadonlySet<string>
  readonly showAllProjects: boolean
  readonly showAllRecent: boolean
  readonly pinnedSectionOpen: boolean
  readonly projectsSectionOpen: boolean
  readonly recentSectionOpen: boolean
  readonly dragState: SidebarDragState | null
  readonly dropTarget: DropTarget | null
  readonly go: (href: string) => void
  readonly closeOnMobile: () => void
  readonly openDeviceDrill: (devId: string, nextHref?: string) => void
  readonly openOrchesDrill: () => void
  readonly openCreateProject: (preferredDeviceId?: string) => void
  readonly openEditProject: (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
    displayName: string,
  ) => void
  readonly openRenameSession: (session: SessionSummary) => void
  readonly openRenameOrches: (conv: { id: string; title: string }) => void
  readonly openDeleteOrches: (conv: { id: string; title: string }) => void
  readonly openPairDevice: (dev: DeviceRecord) => void
  readonly setPrefs: SidebarPrefsSetter
  readonly setProjectExpanded: (projectKey: string, open: boolean) => void
  readonly toggleExpandedSessionProject: (projectKey: string) => void
  readonly setOpenProjectMenuKey: (key: string | null) => void
  readonly setShowAllProjects: (show: boolean) => void
  readonly setShowAllRecent: (show: boolean) => void
  readonly setDragState: Dispatch<SetStateAction<SidebarDragState | null>>
  readonly setDropTarget: Dispatch<SetStateAction<DropTarget | null>>
  readonly togglePin: (session: SessionSummary) => void
  readonly hideSession: (session: SessionSummary) => Promise<void>
  readonly hideProject: (project: CrossDeviceProjectGroup) => Promise<void>
  readonly moveSession: (
    deviceId: string,
    list: SessionSummary[],
    fromIndex: number,
    toIndex: number,
  ) => Promise<void>
  readonly moveProjectInSection: (
    sectionList: readonly CrossDeviceProjectGroup[],
    fromIndex: number,
    toIndex: number,
    opts?: { crossDevice?: boolean },
  ) => Promise<void>
  readonly moveDevice: (fromIndex: number, toIndex: number) => void
  readonly ensureProjectId: (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
  ) => Promise<string>
  readonly markAllRead: (targetSessions?: readonly SessionSummary[]) => Promise<void>
  readonly copyText: (value: string) => void
  readonly isPinned: (session: SessionSummary) => boolean
  readonly isEncrypted: (deviceId: string) => boolean
  readonly isRemoteEnc: (dev: DeviceRecord) => boolean
  readonly isShared: (dev: DeviceRecord) => boolean
  readonly isSharedDeviceId: (id: string) => boolean
  readonly isIsolatedDrill: (dev: DeviceRecord) => boolean
  readonly isUnpairedRemote: (dev: DeviceRecord) => boolean
  readonly deviceName: (id: string) => string
}

const SidebarContext = createContext<SidebarContextValue | null>(null)

export function SidebarContextProvider({
  value,
  children,
}: {
  readonly value: SidebarContextValue
  readonly children: ReactNode
}) {
  return <SidebarContext.Provider value={value}>{children}</SidebarContext.Provider>
}

export function useSidebarContext(): SidebarContextValue {
  const ctx = useContext(SidebarContext)
  if (!ctx) {
    throw new Error("useSidebarContext must be used inside SidebarContextProvider")
  }
  return ctx
}
