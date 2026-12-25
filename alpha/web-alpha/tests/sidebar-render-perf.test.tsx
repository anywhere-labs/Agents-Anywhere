// @vitest-environment happy-dom

/**
 * Render-isolation regression suite for the Slotted Left Sidebar hot path.
 *
 * Verifies with real React 19 DOM rendering + real `SidebarProjectItemSlot` /
 * `SidebarSessionItemSlot` / `SidebarDeviceItemSlot` + real `SidebarProvider` +
 * `KeyedSlotList` that:
 *   1. Expanding/collapsing 1 project triggers 0 re-renders on sibling projects & sessions.
 *   2. Switching active session triggers ONLY the old & new session rows (0 sibling sessions,
 *      0 unrelated sibling projects).
 *   3. Collapsing/expanding the sidebar (`SidebarProvider` `open: true -> false -> true`)
 *      triggers 0 re-renders across ALL project, session, and device rows.
 *   4. Drag-over drop target updates re-render ONLY the targeted row (0 sibling renders).
 */

import { act, cleanup, render } from "@testing-library/react"
import { memo, Profiler, useCallback, useMemo, useState, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))

vi.mock("next/link", () => ({
  default: ({
    href,
    scroll: _scroll,
    children,
    ...rest
  }: {
    href: string
    scroll?: boolean
    children: ReactNode
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

import { Sidebar, SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  SidebarContextProvider,
  type SidebarActions,
  type SidebarUiSnapshot,
} from "@/components/workbench/sidebar-context"
import { SidebarDeviceItemSlot } from "@/components/workbench/sidebar-device-row"
import { SidebarProjectItemSlot } from "@/components/workbench/sidebar-project-row"
import { SidebarSessionItemSlot } from "@/components/workbench/sidebar-session-row"
import {
  createWorkbenchDomainStores,
  KeyedSlotList,
  ObservableStore,
  WebKernelProvider,
  type SlotRegistry,
} from "@/lib/kernel"
import type { SidebarItemSlotProps } from "@/lib/plugins/slot-contracts"
import { WorkbenchDomainStoresContext } from "@/lib/state/workbench-context"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"
import { sessionHref, sessionKey, type CrossDeviceProjectGroup } from "@/lib/workbench/tree"

afterEach(() => {
  cleanup()
})

function makeDevice(id: string, name: string): DeviceRecord {
  return {
    id,
    name,
    presence: "online",
    mode_hint: "normal",
    is_local: true,
  } as DeviceRecord
}

function makeSession(deviceId: string, id: string, cwd: string): SessionSummary {
  return {
    id,
    title: `Title ${id}`,
    agent: "claude-code",
    device_id: deviceId,
    cwd,
    state: "idle",
    unread: false,
    pinned: false,
    updated_at: "2026-12-25T00:00:00.000Z",
  }
}

function makeProject(deviceId: string, name: string, sessionIds: string[]): CrossDeviceProjectGroup {
  const cwd = `/work/${name}`
  return {
    key: `${deviceId}:${cwd}`,
    deviceId,
    deviceName: "Local Mac",
    deviceOnline: true,
    cwd,
    name,
    pinned: false,
    manuallyCreated: false,
    sort_key: "",
    sessions: sessionIds.map((sid) => makeSession(deviceId, sid, cwd)),
    agents: [{ agent: "claude-code", label: "Claude Code", count: sessionIds.length }],
    hasRunning: false,
    updated_at: "2026-12-25T00:00:00.000Z",
  }
}

function createStubActions(
  uiStore: ObservableStore<SidebarUiSnapshot>,
  devices: readonly DeviceRecord[],
): SidebarActions {
  return {
    go: vi.fn(),
    closeOnMobile: vi.fn(),
    openDeviceDrill: vi.fn(),
    openOrchesDrill: vi.fn(),
    openCreateProject: vi.fn(),
    openEditProject: vi.fn(),
    openRenameSession: vi.fn(),
    openRenameOrches: vi.fn(),
    openDeleteOrches: vi.fn(),
    openPairDevice: vi.fn(),
    setPrefs: vi.fn(),
    setProjectExpanded: (projectKey, open) => {
      const next = new Set(uiStore.getSnapshot().expandedProjects)
      if (open) next.add(projectKey)
      else next.delete(projectKey)
      uiStore.patch({ expandedProjects: next })
    },
    toggleExpandedSessionProject: vi.fn(),
    setOpenProjectMenuKey: (key) => uiStore.patch({ openProjectMenuKey: key }),
    setShowAllProjects: vi.fn(),
    setShowAllRecent: vi.fn(),
    setDragState: (next) => {
      const cur = uiStore.getSnapshot().dragState
      uiStore.patch({ dragState: typeof next === "function" ? next(cur) : next })
    },
    setDropTarget: (next) => {
      const cur = uiStore.getSnapshot().dropTarget
      uiStore.patch({ dropTarget: typeof next === "function" ? next(cur) : next })
    },
    getDragState: () => uiStore.getSnapshot().dragState,
    getDevices: () => devices,
    togglePin: vi.fn(),
    hideSession: vi.fn(async () => undefined),
    hideProject: vi.fn(async () => undefined),
    moveSession: vi.fn(async () => undefined),
    moveProjectInSection: vi.fn(async () => undefined),
    moveDevice: vi.fn(),
    ensureProjectId: vi.fn(async () => "proj-id"),
    updateDeviceProject: vi.fn(async () => ({}) as never),
    isDesktopLocalProject: () => true,
    markAllRead: vi.fn(async () => undefined),
    copyText: vi.fn(),
    isPinned: () => false,
    isEncrypted: () => false,
    isRemoteEnc: () => false,
    isShared: () => false,
    isSharedDeviceId: () => false,
    isIsolatedDrill: () => false,
    isUnpairedRemote: () => false,
    deviceName: () => "Local Mac",
  }
}

describe("Sidebar slotted list render isolation", () => {
  it("keeps sibling row renders strictly at 0 across project toggle, session switch, drag hover, and sidebar collapse/expand", () => {
    const dev = makeDevice("dev-1", "Local Mac")
    const projA = makeProject("dev-1", "proj-a", ["a1", "a2", "a3"])
    const projB = makeProject("dev-1", "proj-b", ["b1", "b2"])
    const projC = makeProject("dev-1", "proj-c", ["c1"])
    const projects = [projA, projB, projC]
    const devices = [dev]

    const domainStores = createWorkbenchDomainStores()
    domainStores.topology.patch({ devices, localDevice: dev, devicesLoaded: true })

    const initialSession = projA.sessions[0]!
    const uiStore = new ObservableStore<SidebarUiSnapshot>({
      pathname: sessionHref("dev-1", initialSession.id),
      isMobile: false,
      activeSessionKey: sessionKey(initialSession),
      routeDeviceId: "dev-1",
      onOrchesRoute: false,
      orchesEnabled: true,
      orchesAssistantEnabled: false,
      assistantPrimary: false,
      driveEnabled: false,
      activeDriveTransfers: 0,
      showMobileConnect: false,
      pins: new Set<string>(),
      deviceSortModes: { "dev-1": "recent" },
      expandedProjects: new Set<string>([projA.key, projB.key]),
      expandedSessionProjects: {},
      openProjectMenuKey: null,
      duplicateProjectNames: new Set<string>(),
      showAllProjects: false,
      showAllRecent: false,
      pinnedSectionOpen: true,
      projectsSectionOpen: true,
      recentSectionOpen: true,
      dragState: null,
      dropTarget: null,
    })
    const actions = createStubActions(uiStore, devices)

    const counts = {
      project: new Map<string, number>(),
      session: new Map<string, number>(),
      device: new Map<string, number>(),
    }
    const bump = (bucket: Map<string, number>, key: string) => {
      bucket.set(key, (bucket.get(key) ?? 0) + 1)
    }
    const resetCounts = () => {
      counts.project.clear()
      counts.session.clear()
      counts.device.clear()
    }

    // Use React <Profiler> around each REAL slot component so BOTH parent-triggered prop renders
    // AND internal useSyncExternalStore / Context renders are measured accurately!
    const CountedProjectRow = memo(function CountedProjectRow(props: SidebarItemSlotProps) {
      const id = props.item.kind === "project" ? props.item.project.key : "unknown"
      return (
        <Profiler id={id} onRender={() => bump(counts.project, id)}>
          <SidebarProjectItemSlot {...props} />
        </Profiler>
      )
    })
    const CountedSessionRow = memo(function CountedSessionRow(props: SidebarItemSlotProps) {
      const id = props.item.kind === "session" ? props.item.session.id : "unknown"
      return (
        <Profiler id={id} onRender={() => bump(counts.session, id)}>
          <SidebarSessionItemSlot {...props} />
        </Profiler>
      )
    })
    const CountedDeviceRow = memo(function CountedDeviceRow(props: SidebarItemSlotProps) {
      const id = props.item.kind === "device" ? props.item.device.id : "unknown"
      return (
        <Profiler id={id} onRender={() => bump(counts.device, id)}>
          <SidebarDeviceItemSlot {...props} />
        </Profiler>
      )
    })

    const registerSlots = (registry: SlotRegistry) => {
      registry.register({ name: "sidebar.item", key: "project", order: 10 }, CountedProjectRow)
      registry.register({ name: "sidebar.item", key: "session", order: 20 }, CountedSessionRow)
      registry.register({ name: "sidebar.item", key: "device", order: 30 }, CountedDeviceRow)
    }

    // Memoized sidebar body mirroring WorkbenchSidebar's composition inside <Sidebar>.
    const MemoSidebarBody = memo(function MemoSidebarBody() {
      const getDevKey = useCallback(() => "device" as const, [])
      const getDevId = useCallback((d: DeviceRecord) => d.id, [])
      const getDevProps = useCallback(
        (d: DeviceRecord, idx: number): SidebarItemSlotProps => ({
          item: { kind: "device", device: d, index: idx, assistantMode: false },
        }),
        [],
      )
      const getProjKey = useCallback(() => "project" as const, [])
      const getProjId = useCallback((p: CrossDeviceProjectGroup) => p.key, [])
      const getProjProps = useCallback(
        (p: CrossDeviceProjectGroup): SidebarItemSlotProps => ({
          item: { kind: "project", project: p, sectionList: projects },
        }),
        [],
      )
      return (
        <SidebarContextProvider store={uiStore} actions={actions}>
          <Sidebar collapsible="offcanvas">
            <ul>
              <KeyedSlotList
                name="sidebar.item"
                items={devices}
                getEntryKey={getDevKey}
                getItemKey={getDevId}
                getProps={getDevProps}
              />
            </ul>
            <ul>
              <KeyedSlotList
                name="sidebar.item"
                items={projects}
                getEntryKey={getProjKey}
                getItemKey={getProjId}
                getProps={getProjProps}
              />
            </ul>
          </Sidebar>
        </SidebarContextProvider>
      )
    })

    let setSidebarOpenExternal!: (open: boolean) => void
    function Harness() {
      const [open, setOpen] = useState(true)
      setSidebarOpenExternal = setOpen
      const memoBody = useMemo(() => <MemoSidebarBody />, [])
      return (
        <WebKernelProvider mode="web" registerStaticSlots={registerSlots}>
          <TooltipProvider>
            <WorkbenchDomainStoresContext.Provider value={domainStores}>
              <SidebarProvider open={open} onOpenChange={setOpen}>
                {memoBody}
              </SidebarProvider>
            </WorkbenchDomainStoresContext.Provider>
          </TooltipProvider>
        </WebKernelProvider>
      )
    }

    render(<Harness />)
    expect(counts.project.get(projA.key)).toBe(1)
    expect(counts.project.get(projB.key)).toBe(1)
    expect(counts.project.get(projC.key) ?? 0).toBeGreaterThanOrEqual(1)
    expect(counts.session.get("a1")).toBe(1)
    expect(counts.session.get("b1")).toBe(1)
    expect(counts.device.get("dev-1")).toBe(1)

    // 1. Expand projC -> ONLY projC renders; sibling projA, projB, device, and existing sessions = 0!
    resetCounts()
    act(() => {
      actions.setProjectExpanded(projC.key, true)
    })
    expect(counts.project.get(projC.key) ?? 0).toBeGreaterThanOrEqual(1)
    expect(counts.project.get(projA.key) ?? 0).toBe(0)
    expect(counts.project.get(projB.key) ?? 0).toBe(0)
    expect(counts.device.get("dev-1") ?? 0).toBe(0)
    expect(counts.session.get("a1") ?? 0).toBe(0)
    expect(counts.session.get("b1") ?? 0).toBe(0)

    // 2. Switch active session a1 -> a2 inside projA -> ONLY a1 & a2 (and projA partition key) update;
    //    unrelated session a3, b1, b2, c1 and sibling projects projB, projC = 0!
    resetCounts()
    act(() => {
      const nextSess = projA.sessions[1]!
      uiStore.patch({
        pathname: sessionHref("dev-1", nextSess.id),
        activeSessionKey: sessionKey(nextSess),
      })
    })
    expect(counts.session.get("a1")).toBe(1)
    expect(counts.session.get("a2")).toBe(1)
    expect(counts.session.get("a3") ?? 0).toBe(0)
    expect(counts.session.get("b1") ?? 0).toBe(0)
    expect(counts.session.get("b2") ?? 0).toBe(0)
    expect(counts.session.get("c1") ?? 0).toBe(0)
    expect(counts.project.get(projB.key) ?? 0).toBe(0)
    expect(counts.project.get(projC.key) ?? 0).toBe(0)
    expect(counts.device.get("dev-1") ?? 0).toBe(0)

    // 3. Collapse and re-expand Sidebar (`⌘B`) -> ZERO row re-renders across all devices, projects, sessions!
    resetCounts()
    act(() => {
      setSidebarOpenExternal(false)
    })
    act(() => {
      setSidebarOpenExternal(true)
    })
    expect(counts.project.size).toBe(0)
    expect(counts.session.size).toBe(0)
    expect(counts.device.size).toBe(0)

    // 4. Drag hover over projB -> ONLY projB re-renders (0 renders on projA, projC, sessions, devices)!
    resetCounts()
    act(() => {
      uiStore.patch({ dropTarget: { key: `proj:${projB.key}`, edge: "before" } })
    })
    expect(counts.project.get(projB.key)).toBe(1)
    expect(counts.project.get(projA.key) ?? 0).toBe(0)
    expect(counts.project.get(projC.key) ?? 0).toBe(0)
    expect(counts.session.size).toBe(0)
    expect(counts.device.size).toBe(0)
  })
})
