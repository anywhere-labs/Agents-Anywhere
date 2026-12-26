import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { QueueRows } from "@/components/conversation/queue-rows"
import type { ProjectRecordView, QueuedMessage, SessionSummary } from "@/lib/types/v3"
import { applyAutoReorderOnSend, planAutoReorderOnSend } from "@/lib/workbench/auto-reorder"

function makeSession(
  id: string,
  cwd: string,
  opts: Partial<SessionSummary> = {}
): SessionSummary {
  return {
    id,
    title: id,
    agent: "claude",
    device_id: "dev_1",
    cwd,
    state: "idle",
    unread: false,
    pinned: false,
    updated_at: "2026-12-10T00:00:00.000Z",
    ...opts,
  }
}

function makeProject(
  id: string,
  cwd: string,
  opts: Partial<ProjectRecordView> = {}
): ProjectRecordView {
  return {
    id,
    cwd,
    name: cwd.split("/").pop() || cwd,
    pinned: false,
    sort_key: "",
    archived: false,
    manual: true,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
    ...opts,
  }
}

describe("auto-reorder conversation & project on send", () => {
  const projects: ProjectRecordView[] = [
    makeProject("p_pin", "/repo/pinned", { pinned: true, sort_key: "a0" }),
    makeProject("p_pin2", "/repo/pinned2", { pinned: true, sort_key: "a1" }),
    makeProject("p_a", "/repo/a", { sort_key: "b0" }),
    makeProject("p_b", "/repo/b", { sort_key: "b1" }),
    makeProject("p_c", "/repo/c", { sort_key: "b2" }),
  ]

  const sessions: SessionSummary[] = [
    makeSession("s_pin", "/repo/b", { pinned: true, sort_key: "a0" }),
    makeSession("s_pin2", "/repo/b", { pinned: true, sort_key: "a1" }),
    makeSession("s_1", "/repo/b", { sort_key: "b0" }),
    makeSession("s_2", "/repo/b", { sort_key: "b1" }),
    makeSession("s_3", "/repo/b", { sort_key: "b2" }),
    makeSession("s_a1", "/repo/a", { sort_key: "b0" }),
    makeSession("s_c1", "/repo/c", { sort_key: "b0" }),
  ]

  it("is a no-op when device sort mode is recent (never flips recent devices to manual)", () => {
    const plan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_3",
      sortMode: "recent",
      sessions,
      deviceProjects: projects,
      autoReorderSession: true,
      autoReorderProject: true,
    })
    expect(plan).toEqual({ sessionNextId: null, projectMove: null })
  })

  it("moves unpinned conversation and project to top of their unpinned partitions without crossing pinned items", () => {
    const plan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_3",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      autoReorderSession: true,
      autoReorderProject: true,
    })
    expect(plan.sessionNextId).toBe("s_1")
    expect(plan.projectMove).toEqual({
      target: { id: "p_b", cwd: "/repo/b", name: "b" },
      next: { id: "p_a", cwd: "/repo/a", name: "a" },
    })
  })

  it("moves pinned conversation and pinned project within their pinned partitions only", () => {
    const plan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_pin2",
      sortMode: "manual",
      sessions: [...sessions, makeSession("s_p2", "/repo/pinned2", { sort_key: "b0" })],
      deviceProjects: projects,
      autoReorderSession: true,
      autoReorderProject: true,
    })
    expect(plan.sessionNextId).toBe("s_pin")
    expect(plan.projectMove?.next.id).toBe("p_a")

    const pinnedProjPlan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_p2",
      sortMode: "manual",
      sessions: [...sessions, makeSession("s_p2", "/repo/pinned2", { sort_key: "b0" })],
      deviceProjects: projects,
      autoReorderSession: true,
      autoReorderProject: true,
    })
    expect(pinnedProjPlan.sessionNextId).toBeNull()
    expect(pinnedProjPlan.projectMove).toEqual({
      target: { id: "p_pin2", cwd: "/repo/pinned2", name: "pinned2" },
      next: { id: "p_pin", cwd: "/repo/pinned", name: "pinned" },
    })
  })

  it("respects each toggle independently and no-ops when already first", () => {
    const onlySession = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_3",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      autoReorderSession: true,
      autoReorderProject: false,
    })
    expect(onlySession).toEqual({ sessionNextId: "s_1", projectMove: null })

    const onlyProject = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_3",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      autoReorderSession: false,
      autoReorderProject: true,
    })
    expect(onlyProject.sessionNextId).toBeNull()
    expect(onlyProject.projectMove?.target.id).toBe("p_b")

    const alreadyFirst = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_a1",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      autoReorderSession: true,
      autoReorderProject: true,
    })
    expect(alreadyFirst).toEqual({ sessionNextId: null, projectMove: null })
  })

  it("respects browser-local pins without crossing Connector pinned/unpinned partitions", () => {
    // s_1 is pinned locally only (remote pinned=false); s_2 and s_3 are unpinned locally & remotely.
    // Sending in s_3 must move s_3 ahead of s_2 (first non-locally-pinned), never ahead of s_1.
    const plan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_3",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      localPins: new Set(["dev_1:s_1"]),
      autoReorderSession: true,
      autoReorderProject: false,
    })
    expect(plan.sessionNextId).toBe("s_2")
  })

  it("does not materialize a brand-new project that is not registered yet", () => {
    // Connector owns auto-discovery and places new projects itself; auto-reorder must not call ensure_project.
    const plan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_new",
      cwd: "/repo/brand-new",
      agent: "claude",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      autoReorderSession: false,
      autoReorderProject: true,
    })
    expect(plan.projectMove).toBeNull()
  })

  it("skips a removed project instead of reviving it from session-derived groups", () => {
    // delete_project removes the project row but keeps sessions, so the deleted cwd still forms a
    // session-derived group without a project id. Sending must not reorder or re-register it.
    const projectsAfterRemoval = projects.filter((p) => p.id !== "p_b")
    const plan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_3",
      sortMode: "manual",
      sessions,
      deviceProjects: projectsAfterRemoval,
      autoReorderSession: true,
      autoReorderProject: true,
    })
    expect(plan.projectMove).toBeNull()
  })

  it("skips an archived project instead of unarchiving it through ensure_project", () => {
    const archivedProjects = [
      ...projects,
      makeProject("p_hidden", "/repo/hidden", { archived: true, sort_key: "b9" }),
    ]
    const hiddenSessions = [...sessions, makeSession("s_hidden", "/repo/hidden", { sort_key: "b0" })]
    const plan = planAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_hidden",
      sortMode: "manual",
      sessions: hiddenSessions,
      deviceProjects: archivedProjects,
      autoReorderSession: false,
      autoReorderProject: true,
    })
    expect(plan.projectMove).toBeNull()
  })

  it("executes only persisted reorders via applyAutoReorderOnSend and never creates projects", async () => {
    const reorderDeviceProject = vi.fn(async (_d: string, id: string) => makeProject(id, "/repo/brand-new"))
    const reorderDeviceSession = vi.fn(async () => undefined)

    await applyAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_3",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      autoReorderSession: true,
      autoReorderProject: true,
      reorderDeviceProject,
      reorderDeviceSession,
    })

    expect(reorderDeviceSession).toHaveBeenCalledWith("dev_1", "s_3", null, "s_1")
    expect(reorderDeviceProject).toHaveBeenCalledWith("dev_1", "p_b", null, "p_a")

    reorderDeviceProject.mockClear()
    await applyAutoReorderOnSend({
      deviceId: "dev_1",
      sessionId: "s_new",
      cwd: "/repo/brand-new",
      agent: "claude",
      sortMode: "manual",
      sessions,
      deviceProjects: projects,
      autoReorderSession: false,
      autoReorderProject: true,
      reorderDeviceProject,
      reorderDeviceSession,
    })

    expect(reorderDeviceProject).not.toHaveBeenCalled()
  })
})

describe("nested full-width QueueRows tray", () => {
  const sampleQueue: QueuedMessage[] = [
    {
      client_msg_id: "q_1",
      author: "user",
      content: "Follow-up task queued behind composer",
    },
  ]

  it("renders full-width nested geometry by default without horizontal inset", () => {
    const html = renderToStaticMarkup(
      <QueueRows
        queued={sampleQueue}
        canSteer
        onSteer={() => {}}
        onEdit={() => {}}
        onRemove={() => {}}
      />
    )
    expect(html).toContain('data-slot="queue-tray"')
    expect(html).toContain("w-full")
    expect(html).toContain("rounded-t-card")
    expect(html).toContain("-mb-[var(--radius-card)]")
    expect(html).toContain("pb-[var(--radius-card)]")
    expect(html).not.toContain("mx-6")
  })

  it("renders an independent full rounded card when detached", () => {
    const html = renderToStaticMarkup(
      <QueueRows
        queued={sampleQueue}
        canSteer
        detached
        onSteer={() => {}}
        onEdit={() => {}}
        onRemove={() => {}}
      />
    )
    expect(html).toContain('data-slot="queue-tray-detached"')
    expect(html).toContain("rounded-card")
    expect(html).toContain("mb-3")
    expect(html).not.toContain("-mb-[var(--radius-card)]")
  })
})
