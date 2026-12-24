import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import type { AapSession } from "@/lib/aap/web-client"
import { createSessionMergeState, patchDeviceSessionMeta } from "@/lib/mesh/session-merge"
import type { ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import {
  buildProjectGroups,
  buildSidebarSections,
  collectHiddenItemsForDevice,
  deviceProjects,
  filterVisibleSessions,
  findHiddenParentProject,
  sessionKey,
} from "@/lib/workbench/tree"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    title: overrides.id,
    agent: "codex",
    device_id: "dev-1",
    cwd: "/work/alpha",
    state: "idle",
    unread: false,
    pinned: false,
    updated_at: "2026-12-12T00:00:00Z",
    ...overrides,
  }
}

function makeProject(overrides: Partial<ProjectRecordView> & { id: string; cwd: string }): ProjectRecordView {
  return {
    name: overrides.cwd.split("/").at(-1) || overrides.cwd,
    pinned: false,
    sort_key: "a0",
    archived: false,
    manual: true,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-12T00:00:00Z",
    ...overrides,
  }
}

describe("Unified Hide visibility rules", () => {
  const devices = [{ id: "dev-1", name: "MacBook", presence: "online" as const }]

  it("hiding a project hides all non-pinned sessions under it (even running or worktree) while keeping pinned sessions visible", () => {
    const records: ProjectRecordView[] = [
      makeProject({ id: "p-alpha", cwd: "/work/alpha", name: "Alpha", archived: true }),
      makeProject({ id: "p-beta", cwd: "/work/beta", name: "Beta", archived: false }),
    ]
    const sessions: SessionSummary[] = [
      makeSession({ id: "s-alpha-idle", cwd: "/work/alpha", state: "idle", pinned: false }),
      makeSession({ id: "s-alpha-running", cwd: "/work/alpha", state: "running", pinned: false }),
      makeSession({
        id: "s-alpha-worktree",
        cwd: "/work/alpha/.claude/worktrees/feat-x",
        state: "idle",
        pinned: false,
      }),
      makeSession({ id: "s-alpha-pinned-backend", cwd: "/work/alpha", pinned: true }),
      makeSession({ id: "s-alpha-pinned-local", cwd: "/work/alpha", pinned: false }),
      makeSession({ id: "s-beta-normal", cwd: "/work/beta", pinned: false }),
    ]
    const localPins = new Set([sessionKey(sessions[4]!)])
    const projectsMap = { "dev-1": records }

    // 1. Sidebar hides Alpha completely (never resurrected by running or pinned sessions),
    //    while keeping BOTH backend-pinned and local-pinned sessions visible in Pinned!
    const sidebar = buildSidebarSections({
      devices,
      sessions,
      deviceProjectsMap: projectsMap,
      localPins,
    })
    expect([...sidebar.pinnedProjects, ...sidebar.regularProjects].map((p) => p.cwd)).toEqual(["/work/beta"])
    expect(sidebar.pinnedSessions.map((s) => s.id).sort()).toEqual([
      "s-alpha-pinned-backend",
      "s-alpha-pinned-local",
    ])
    expect(sidebar.recentSessions).toEqual([])

    // 2. Device project groups and project picker exclude Alpha unconditionally.
    expect(buildProjectGroups("dev-1", sessions, records, "recent", localPins).map((g) => g.cwd)).toEqual([
      "/work/beta",
    ])
    expect(deviceProjects(sessions, [], records, undefined, { deviceId: "dev-1" }).map((p) => p.cwd)).toEqual([
      "/work/beta",
    ])

    // 3. Unified visible session filter excludes non-pinned sessions under Alpha, keeps pinned ones and Beta.
    const visible = filterVisibleSessions(sessions, projectsMap, { localPins })
    expect(visible.map((s) => s.id).sort()).toEqual([
      "s-alpha-pinned-backend",
      "s-alpha-pinned-local",
      "s-beta-normal",
    ])

    // 4. Device Settings › Hidden counts ONLY non-pinned sessions hidden alongside Alpha (3: idle, running, worktree).
    const hiddenItems = collectHiddenItemsForDevice("dev-1", sessions, records, { localPins })
    expect(hiddenItems.hiddenProjects).toHaveLength(1)
    expect(hiddenItems.hiddenProjects[0]).toMatchObject({
      canonicalCwd: "/work/alpha",
      hiddenSessionCount: 3,
    })
    expect(hiddenItems.hiddenSessions).toEqual([])
  })

  it("individually hidden sessions disappear everywhere (including pinned) and appear in Device Settings › Hidden", () => {
    const records: ProjectRecordView[] = [
      makeProject({ id: "p-alpha", cwd: "/work/alpha", name: "Alpha", archived: true }),
      makeProject({ id: "p-beta", cwd: "/work/beta", name: "Beta", archived: false }),
    ]
    const sessions: SessionSummary[] = [
      makeSession({ id: "s-hidden-beta", cwd: "/work/beta", archived: true, pinned: true }),
      makeSession({ id: "s-hidden-in-hidden-proj", cwd: "/work/alpha", archived: true, pinned: false }),
      makeSession({ id: "s-system-hidden", cwd: "/work/beta", hidden: true }),
      makeSession({ id: "s-visible-beta", cwd: "/work/beta" }),
      makeSession({ id: "s-hidden-temp", cwd: "", archived: true }),
    ]
    const projectsMap = { "dev-1": records }

    const sidebar = buildSidebarSections({ devices, sessions, deviceProjectsMap: projectsMap })
    expect(sidebar.pinnedSessions).toEqual([])
    expect(sidebar.recentSessions).toEqual([])
    expect(sidebar.regularProjects.map((p) => p.cwd)).toEqual(["/work/beta"])
    expect(sidebar.regularProjects[0]?.sessions.map((s) => s.id)).toEqual(["s-visible-beta"])

    expect(filterVisibleSessions(sessions, projectsMap).map((s) => s.id)).toEqual(["s-visible-beta"])

    const hiddenItems = collectHiddenItemsForDevice("dev-1", sessions, records)
    // System-suppressed `s-system-hidden` is never shown in recovery UI.
    expect(hiddenItems.hiddenSessions.map((h) => h.session.id).sort()).toEqual([
      "s-hidden-beta",
      "s-hidden-in-hidden-proj",
      "s-hidden-temp",
    ])
    const nested = hiddenItems.hiddenSessions.find((h) => h.session.id === "s-hidden-in-hidden-proj")
    expect(nested).toMatchObject({
      parentProjectId: "p-alpha",
      parentProjectName: "Alpha",
    })
    // Restoring a session under a hidden project resolves its hidden parent project so it can be unhidden too.
    expect(findHiddenParentProject("dev-1", sessions[1]!, records)?.id).toBe("p-alpha")
    expect(findHiddenParentProject("dev-1", sessions[0]!, records)).toBeNull()
  })

  it("maps aa/archived & aa/hidden from AAP sessions and patches session metadata optimistically", () => {
    const aapSession = {
      id: "codex:ses_hide_1",
      title: "Hidden chat",
      agent: { id: "codex", title: "Codex" },
      cwd: "/work/alpha",
      status: "idle",
      created_at: "2026-12-12T00:00:00Z",
      updated_at: "2026-12-12T01:00:00Z",
      ext: {
        "aa/archived": true,
        "aa/pinned": false,
      },
    } as unknown as AapSession

    const summary = mapAapSessionSummary(aapSession, "dev-1")
    expect(summary.archived).toBe(true)
    expect(summary.hidden).toBeUndefined()

    const state = createSessionMergeState({
      "dev-1": { projects: ["/work/alpha"], sessions: [{ ...summary, archived: false, pinned: true }] },
    })
    const patched = patchDeviceSessionMeta(state, "dev-1", "codex:ses_hide_1", {
      archived: true,
      pinned: false,
    })
    expect(patched.byDevice["dev-1"]?.sessions[0]).toMatchObject({ archived: true, pinned: false })
  })

  it("removes archive/delete actions on device projects and sessions in favor of unified Hide + Device Settings recovery", () => {
    const sidebarSrc = [
      readFileSync(path.join(root, "components/workbench/workbench-sidebar.tsx"), "utf8"),
      readFileSync(path.join(root, "components/workbench/sidebar-project-row.tsx"), "utf8"),
      readFileSync(path.join(root, "components/workbench/sidebar-session-row.tsx"), "utf8"),
    ].join("\n")
    const deviceSrc = readFileSync(path.join(root, "app/(workbench)/devices/[deviceId]/page.tsx"), "utf8")
    const headerSrc = readFileSync(path.join(root, "components/conversation/conversation-header.tsx"), "utf8")
    const sessionSrc = readFileSync(
      path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    const settingsSrc = readFileSync(path.join(root, "components/workbench/device-settings-dialog.tsx"), "utf8")

    expect(sidebarSrc).toContain('t("projects.hide")')
    expect(sidebarSrc).toContain('t("conv.hide")')
    expect(sidebarSrc).not.toContain('t("projects.archive")')
    expect(sidebarSrc).not.toContain("tunnelManager.deleteSession")

    expect(deviceSrc).toContain('t("projects.hide")')
    expect(deviceSrc).toContain('t("conv.hide")')
    expect(deviceSrc).not.toContain('t("projects.archive")')
    expect(deviceSrc).not.toContain('t("projects.delete")')
    expect(deviceSrc).not.toContain('t("projects.archivedSection")')
    expect(deviceSrc).not.toContain("tunnelManager.deleteSession")

    expect(headerSrc).toContain('t("conv.hide")')
    expect(headerSrc).not.toContain('t("conv.delete")')
    expect(sessionSrc).not.toContain("tunnelManager.deleteSession")

    const embedDeviceSrc = readFileSync(path.join(root, "components/mobile-embed/embed-device-view.tsx"), "utf8")
    expect(embedDeviceSrc).toContain('t("projects.hide")')
    expect(embedDeviceSrc).toContain('t("conv.hide")')
    expect(embedDeviceSrc).toContain("filterVisibleSessions(")
    expect(embedDeviceSrc).not.toContain('t("projects.archive")')
    expect(embedDeviceSrc).not.toContain('t("projects.delete")')
    expect(embedDeviceSrc).not.toContain('t("projects.archivedSection")')
    expect(embedDeviceSrc).not.toContain("deleteDeviceProject")
    expect(embedDeviceSrc).not.toContain("tunnelManager.deleteSession")
    expect(embedDeviceSrc).not.toContain('t("conv.deleteTitle")')

    expect(settingsSrc).toContain('id: "hidden"')
    expect(settingsSrc).toContain('data-slot="device-hidden-panel"')
    expect(settingsSrc).toContain('data-slot="hidden-project-row"')
    expect(settingsSrc).toContain('data-slot="hidden-session-row"')
  })
})
