// @vitest-environment happy-dom

/**
 * Render-isolation regression suite for the Left Sidebar hot path.
 *
 * Verifies with real React 19 DOM rendering + real `SidebarProjectRow` / `SidebarSessionRow` /
 * `SidebarDeviceRow` + real `SidebarProvider` + `useSidebarActions` (UI) + `createScopedStoreContext`
 * that:
 *   1. Expanding/collapsing 1 project triggers 0 re-renders on sibling projects, sessions, & devices.
 *   2. Switching active session triggers ONLY the old & new session rows (0 sibling sessions,
 *      0 unrelated sibling projects, 0 devices).
 *   3. Collapsing/expanding the sidebar (`SidebarProvider` `open: true -> false -> true`)
 *      triggers 0 re-renders across the sidebar shell (reading `useUiSidebarActions`) and ALL
 *      project, session, and device rows.
 *   4. Drag-over drop target updates re-render ONLY the targeted row (0 sibling renders).
 */

import { act, cleanup, render } from "@testing-library/react"
import { memo, Profiler, useMemo, useState, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    scroll?: boolean
    children: ReactNode
  }) => {
    const linkProps = { ...rest }
    delete linkProps.scroll
    return (
      <a href={href} {...linkProps}>
        {children}
      </a>
    )
  },
}))

import {
  Sidebar,
  SidebarProvider,
  useSidebarActions as useUiSidebarActions,
} from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  SidebarContextProvider,
  type SidebarActions,
  type SidebarUiSnapshot,
} from "@/components/workbench/sidebar-context"
import { SidebarDeviceRow } from "@/components/workbench/sidebar-device-row"
import { SidebarProjectRow } from "@/components/workbench/sidebar-project-row"
import { SidebarSessionRow } from "@/components/workbench/sidebar-session-row"
import { createWorkbenchDomainStores, ObservableStore } from "@/lib/kernel"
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
    closeDrill: vi.fn(),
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

describe("Sidebar list render isolation", () => {
  it("keeps sibling row renders strictly at 0 across project toggle, session switch, drag hover, and sidebar collapse/expand", () => {
    const dev = makeDevice("dev-1", "Local Mac")
    const projA = makeProject("dev-1", "proj-a", ["a1", "a2", "a3"])
    const projB = makeProject("dev-1", "proj-b", ["b1", "b2"])
    const projC = makeProject("dev-1", "proj-c", ["c1"])
    const projects = [projA, projB, projC]
    const devices = [dev]
    const recentSessions = [projA.sessions[0]!, projA.sessions[1]!, projA.sessions[2]!, projB.sessions[0]!]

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
      shell: 0,
      project: new Map<string, number>(),
      session: new Map<string, number>(),
      device: new Map<string, number>(),
    }
    const bump = (bucket: Map<string, number>, key: string) => {
      bucket.set(key, (bucket.get(key) ?? 0) + 1)
    }
    const resetCounts = () => {
      counts.shell = 0
      counts.project.clear()
      counts.session.clear()
      counts.device.clear()
    }

    // Memoized sidebar body mirroring WorkbenchSidebar's direct rendering + `useUiSidebarActions()`.
    const MemoSidebarBody = memo(function MemoSidebarBody() {
      const { setOpenMobile } = useUiSidebarActions()
      expect(typeof setOpenMobile).toBe("function")
      counts.shell += 1
      return (
        <SidebarContextProvider store={uiStore} actions={actions}>
          <Sidebar collapsible="offcanvas">
            <ul>
              {devices.map((d, idx) => (
                <Profiler key={d.id} id={d.id} onRender={() => bump(counts.device, d.id)}>
                  <SidebarDeviceRow device={d} index={idx} assistantMode={false} />
                </Profiler>
              ))}
            </ul>
            <ul>
              {projects.map((p) => (
                <Profiler key={p.key} id={p.key} onRender={() => bump(counts.project, p.key)}>
                  <SidebarProjectRow project={p} sectionList={projects} />
                </Profiler>
              ))}
            </ul>
            <ul>
              {recentSessions.map((s) => (
                <Profiler key={s.id} id={s.id} onRender={() => bump(counts.session, s.id)}>
                  <SidebarSessionRow session={s} showAge />
                </Profiler>
              ))}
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
        <TooltipProvider>
          <WorkbenchDomainStoresContext.Provider value={domainStores}>
            <SidebarProvider open={open} onOpenChange={setOpen}>
              {memoBody}
            </SidebarProvider>
          </WorkbenchDomainStoresContext.Provider>
        </TooltipProvider>
      )
    }

    render(<Harness />)
    expect(counts.shell).toBe(1)
    expect(counts.project.get(projA.key)).toBe(1)
    expect(counts.project.get(projB.key)).toBe(1)
    expect(counts.project.get(projC.key)).toBe(1)
    expect(counts.session.get("a1")).toBe(1)
    expect(counts.session.get("b1")).toBe(1)
    expect(counts.device.get("dev-1")).toBe(1)

    // 1. Expand projC -> ONLY projC renders; sibling projA, projB, device, and sessions = 0!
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

    // 2. Switch active session a1 -> a2 inside projA -> ONLY a1 & a2 (and projA) update;
    //    unrelated session a3, b1 and sibling projects projB, projC, device = 0!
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
    expect(counts.project.get(projB.key) ?? 0).toBe(0)
    expect(counts.project.get(projC.key) ?? 0).toBe(0)
    expect(counts.device.get("dev-1") ?? 0).toBe(0)

    // 3. Collapse and re-expand Sidebar (`⌘B`) -> ZERO shell & row re-renders across all items!
    resetCounts()
    act(() => {
      setSidebarOpenExternal(false)
    })
    act(() => {
      setSidebarOpenExternal(true)
    })
    expect(counts.shell).toBe(0)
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
