"use client"

/**
 * Scoped reactive state & stable-action contexts for Left Sidebar rows and coarse-grained Slot
 * panes (`sidebar.drill.pane`, `sidebar.nav.top`), built on `createScopedStoreContext`.
 *
 * Rows read actions via `useSidebarActions()` (constant reference, 0 rerenders) and subscribe to
 * their own scalar slices via `useSidebarStore(selector)` (0 sibling rerenders on toggle/switch).
 */

import type { Dispatch, SetStateAction } from "react"

import { createScopedStoreContext, type ObservableStore } from "@/lib/kernel"
import type { DeviceRecord, ProjectRecordView, SessionSummary } from "@/lib/types/v3"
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

/** Reactive UI snapshot published through a single `ObservableStore` for fine-grained row selectors. */
export interface SidebarUiSnapshot {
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
}

/** Stable, ref-backed actions & imperative event-time queries (identity never changes across renders). */
export interface SidebarActions {
  readonly go: (href: string) => void
  readonly closeOnMobile: () => void
  readonly closeDrill: (shouldGoHome: boolean) => void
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
  readonly getDragState: () => SidebarDragState | null
  readonly getDevices: () => readonly DeviceRecord[]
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
  readonly updateDeviceProject: (
    deviceId: string,
    projectId: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean },
  ) => Promise<ProjectRecordView>
  readonly isDesktopLocalProject: (deviceId: string) => boolean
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

const SidebarScope = createScopedStoreContext<SidebarUiSnapshot, SidebarActions>("Sidebar")

export const SidebarContextProvider = SidebarScope.Provider
export const useSidebarActions = SidebarScope.useActions
export const useSidebarUiStore = SidebarScope.useStore
export const useSidebarStore = SidebarScope.useSlice

const EPHEMERAL_UI_DEFAULTS = {
  expandedSessionProjects: {} as Readonly<Record<string, boolean>>,
  openProjectMenuKey: null as string | null,
  dragState: null as SidebarDragState | null,
  dropTarget: null as DropTarget | null,
}

type EphemeralUiKey = keyof typeof EPHEMERAL_UI_DEFAULTS

export type SidebarSyncedUiFields = Omit<SidebarUiSnapshot, EphemeralUiKey>

export type SidebarLiveActionHandlers = Omit<
  SidebarActions,
  | "toggleExpandedSessionProject"
  | "setOpenProjectMenuKey"
  | "setDragState"
  | "setDropTarget"
  | "getDragState"
>

/**
 * Owns the stable `ObservableStore<SidebarUiSnapshot>` and ref-backed `SidebarActions` for
 * `WorkbenchSidebar`, keeping ephemeral menu/drag/session-expansion mutations inside the store
 * without re-rendering the sidebar shell.
 */
export function useSidebarStoreBridge(
  syncedUi: SidebarSyncedUiFields,
  liveHandlers: SidebarLiveActionHandlers,
): {
  readonly store: ObservableStore<SidebarUiSnapshot>
  readonly actions: SidebarActions
} {
  return SidebarScope.useCreateScope<EphemeralUiKey>(
    syncedUi,
    (store) => ({
      ...liveHandlers,
      toggleExpandedSessionProject: (projectKey) => {
        const prev = store.getSnapshot().expandedSessionProjects
        store.patch({
          expandedSessionProjects: { ...prev, [projectKey]: !prev[projectKey] },
        })
      },
      setOpenProjectMenuKey: (key) => {
        if (store.getSnapshot().openProjectMenuKey !== key) {
          store.patch({ openProjectMenuKey: key })
        }
      },
      setDragState: (next) => {
        const cur = store.getSnapshot().dragState
        const resolved = typeof next === "function" ? next(cur) : next
        if (resolved !== cur) store.patch({ dragState: resolved })
      },
      setDropTarget: (next) => {
        const cur = store.getSnapshot().dropTarget
        const resolved = typeof next === "function" ? next(cur) : next
        if (resolved !== cur) store.patch({ dropTarget: resolved })
      },
      getDragState: () => store.getSnapshot().dragState,
    }),
    EPHEMERAL_UI_DEFAULTS,
  )
}
