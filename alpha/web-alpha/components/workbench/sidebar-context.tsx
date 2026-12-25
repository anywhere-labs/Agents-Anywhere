"use client"

/**
 * Split reactive state & stable-action contexts for Left Sidebar Slot plugins
 * (`sidebar.drill.pane`, `sidebar.nav.top`, `sidebar.item`).
 *
 * Performance invariants:
 * - `SidebarActionsContext` holds ref-backed stable callbacks whose object identity NEVER changes,
 *   so row components reading `useSidebarActions()` never re-render when unrelated UI state moves.
 * - `SidebarStoreContext` holds a stable `ObservableStore<SidebarUiSnapshot>` whose provider value
 *   NEVER changes; rows subscribe via `useSidebarStore(selector)` to only their own scalar booleans
 *   (e.g. `isActive`, `isExpanded`, `dropEdge`), yielding 0 sibling row re-renders on toggle/switch.
 */

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react"

import {
  ObservableStore,
  shallowEqual,
  useStore,
  type ReadonlyObservableStore,
} from "@/lib/kernel"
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

export type SidebarContextValue = SidebarUiSnapshot & SidebarActions

const SidebarStoreContext = createContext<ReadonlyObservableStore<SidebarUiSnapshot> | null>(null)
const SidebarActionsContext = createContext<SidebarActions | null>(null)

export function SidebarContextProvider({
  store,
  actions,
  children,
}: {
  readonly store: ReadonlyObservableStore<SidebarUiSnapshot>
  readonly actions: SidebarActions
  readonly children: ReactNode
}) {
  return (
    <SidebarActionsContext.Provider value={actions}>
      <SidebarStoreContext.Provider value={store}>{children}</SidebarStoreContext.Provider>
    </SidebarActionsContext.Provider>
  )
}

export function useSidebarActions(): SidebarActions {
  const actions = useContext(SidebarActionsContext)
  if (!actions) {
    throw new Error("useSidebarActions must be used inside SidebarContextProvider")
  }
  return actions
}

export function useSidebarUiStore(): ReadonlyObservableStore<SidebarUiSnapshot> {
  const store = useContext(SidebarStoreContext)
  if (!store) {
    throw new Error("useSidebarStore must be used inside SidebarContextProvider")
  }
  return store
}

export function useSidebarStore<S = SidebarUiSnapshot>(
  selector?: (state: SidebarUiSnapshot) => S,
  isEqual: (a: S, b: S) => boolean = shallowEqual,
): S {
  return useStore(useSidebarUiStore(), selector, isEqual)
}

/** Legacy full-snapshot hook (prefer `useSidebarActions()` + `useSidebarStore(selector)` in hot paths). */
export function useSidebarContext(): SidebarContextValue {
  const snap = useSidebarStore()
  const actions = useSidebarActions()
  return { ...snap, ...actions }
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export type SidebarSyncedUiFields = Omit<
  SidebarUiSnapshot,
  "expandedSessionProjects" | "openProjectMenuKey" | "dragState" | "dropTarget"
>

export type SidebarLiveActionHandlers = Omit<
  SidebarActions,
  | "toggleExpandedSessionProject"
  | "setOpenProjectMenuKey"
  | "setDragState"
  | "setDropTarget"
  | "getDragState"
> & {
  readonly closeDrill: (shouldGoHome: boolean) => void
}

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
  readonly stableCloseDrill: (shouldGoHome: boolean) => void
} {
  const [store] = useState(
    () =>
      new ObservableStore<SidebarUiSnapshot>({
        ...syncedUi,
        expandedSessionProjects: {},
        openProjectMenuKey: null,
        dragState: null,
        dropTarget: null,
      }),
  )

  useIsomorphicLayoutEffect(() => {
    const cur = store.getSnapshot()
    const next: SidebarUiSnapshot = {
      ...syncedUi,
      expandedSessionProjects: cur.expandedSessionProjects,
      openProjectMenuKey: cur.openProjectMenuKey,
      dragState: cur.dragState,
      dropTarget: cur.dropTarget,
    }
    if (!shallowEqual(cur, next)) {
      store.setState(next)
    }
  })

  const handlersRef = useRef(liveHandlers)
  useIsomorphicLayoutEffect(() => {
    handlersRef.current = liveHandlers
  })

  const actions = useMemo<SidebarActions>(
    () => ({
      go: (href) => handlersRef.current.go(href),
      closeOnMobile: () => handlersRef.current.closeOnMobile(),
      openDeviceDrill: (devId, nextHref) => handlersRef.current.openDeviceDrill(devId, nextHref),
      openOrchesDrill: () => handlersRef.current.openOrchesDrill(),
      openCreateProject: (preferredDeviceId) =>
        handlersRef.current.openCreateProject(preferredDeviceId),
      openEditProject: (deviceId, project, displayName) =>
        handlersRef.current.openEditProject(deviceId, project, displayName),
      openRenameSession: (session) => handlersRef.current.openRenameSession(session),
      openRenameOrches: (conv) => handlersRef.current.openRenameOrches(conv),
      openDeleteOrches: (conv) => handlersRef.current.openDeleteOrches(conv),
      openPairDevice: (dev) => handlersRef.current.openPairDevice(dev),
      setPrefs: (patch) => handlersRef.current.setPrefs(patch),
      setProjectExpanded: (projectKey, open) =>
        handlersRef.current.setProjectExpanded(projectKey, open),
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
      setShowAllProjects: (show) => handlersRef.current.setShowAllProjects(show),
      setShowAllRecent: (show) => handlersRef.current.setShowAllRecent(show),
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
      getDevices: () => handlersRef.current.getDevices(),
      togglePin: (session) => handlersRef.current.togglePin(session),
      hideSession: (session) => handlersRef.current.hideSession(session),
      hideProject: (project) => handlersRef.current.hideProject(project),
      moveSession: (deviceId, list, fromIndex, toIndex) =>
        handlersRef.current.moveSession(deviceId, list, fromIndex, toIndex),
      moveProjectInSection: (sectionList, fromIndex, toIndex, opts) =>
        handlersRef.current.moveProjectInSection(sectionList, fromIndex, toIndex, opts),
      moveDevice: (fromIndex, toIndex) => handlersRef.current.moveDevice(fromIndex, toIndex),
      ensureProjectId: (deviceId, project) =>
        handlersRef.current.ensureProjectId(deviceId, project),
      updateDeviceProject: (deviceId, projectId, patch) =>
        handlersRef.current.updateDeviceProject(deviceId, projectId, patch),
      isDesktopLocalProject: (deviceId) => handlersRef.current.isDesktopLocalProject(deviceId),
      markAllRead: (targetSessions) => handlersRef.current.markAllRead(targetSessions),
      copyText: (value) => handlersRef.current.copyText(value),
      isPinned: (session) => handlersRef.current.isPinned(session),
      isEncrypted: (deviceId) => handlersRef.current.isEncrypted(deviceId),
      isRemoteEnc: (dev) => handlersRef.current.isRemoteEnc(dev),
      isShared: (dev) => handlersRef.current.isShared(dev),
      isSharedDeviceId: (id) => handlersRef.current.isSharedDeviceId(id),
      isIsolatedDrill: (dev) => handlersRef.current.isIsolatedDrill(dev),
      isUnpairedRemote: (dev) => handlersRef.current.isUnpairedRemote(dev),
      deviceName: (id) => handlersRef.current.deviceName(id),
    }),
    [store],
  )

  const stableCloseDrill = useMemo(
    () => (shouldGoHome: boolean) => handlersRef.current.closeDrill(shouldGoHome),
    [],
  )

  return { store, actions, stableCloseDrill }
}
