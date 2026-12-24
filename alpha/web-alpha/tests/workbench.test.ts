import { describe, expect, it } from "vitest"
import { ErrorCode, MeshCallError } from "meshcall/web"

import { outputText } from "@/components/conversation/text"
import { AapClientError } from "@/lib/aap/web-client"
import { bytesToBase64Url, isUnimplemented, planTransfer, rpcCap } from "@/lib/attachments/transfer"
import { isMissingCwdRpcError, isMissingPathRpcError } from "@/lib/errors/rpc-error"
import type { AgentEntry, AgentInstallJob, ConfigOption, DriveQuotaView, SessionSummary } from "@/lib/types/v3"
import { AGENT_MARKS } from "@/components/workbench/agent-marks"
import { mapGeneratedAgentToEntry } from "@/lib/mesh/device-tunnel"
import { resolveAgentMarkForNotification } from "@/lib/notifications/notification-icon"
import {
  byName,
  installNews,
  isGatewayUrl,
  isInstalled,
  isInstalling,
  keepsGatewayKey,
  preferredMethod,
  splitAgents,
  type ListedAgent,
} from "@/lib/workbench/agents"
import { rememberStart, rememberStartSelection, toggleIn, updateLocalPrefs } from "@/lib/workbench/local-prefs"
import { joinArgs, splitArgs } from "@/lib/workbench/args"
import { signInNeeded, signInText } from "@/lib/workbench/sign-in"
import { changedPicks, withPicks } from "@/lib/workbench/prepared-agent"
import { titleFromMessage } from "@/lib/workbench/title"
import { clientAuthorOf } from "@/lib/workbench/authors"
import {
  agentLabel,
  buildDeviceTree,
  buildProjectGroups,
  buildSidebarSections,
  capSidebarSessions,
  deviceProjects,
  isPathWithin,
  isRemoteEncryptedDevice,
  isTemporarySession,
  isWorktreePath,
  matchesQuery,
  projectCwdOf,
  projectName,
  resolveProjectCwd,
  tildePath,
} from "@/lib/workbench/tree"
import { diffSides, mergeDiffSides, parseUnifiedDiff } from "@/lib/workbench/unified-diff"

const MiB = 1024 * 1024

function session(id: string, agent: string, cwd: string, updated: string, device = "dev1"): SessionSummary {
  return { id, title: id, agent, device_id: device, cwd, state: "idle", unread: false, pinned: false, updated_at: updated }
}

function quota(patch: Partial<DriveQuotaView> = {}): DriveQuotaView {
  return {
    enabled: true,
    rpc_direct_max_bytes: 10 * MiB,
    quota_bytes: 1024 * MiB,
    used_bytes: 0,
    reserved_bytes: 0,
    remaining_bytes: 1024 * MiB,
    max_file_bytes: 100 * MiB,
    default_ttl_seconds: 604800,
    max_ttl_seconds: 604800,
    file_count: 0,
    policy_source: "default",
    ...patch,
  }
}

describe("workbench tree (device → agent → project → conversation)", () => {
  it("groups by agent then directory, newest first at every level", () => {
    const tree = buildDeviceTree([
      session("a", "pi", "/Users/me/web", "2026-11-20T10:00:00Z"),
      session("b", "claude", "/Users/me/web", "2026-11-22T10:00:00Z"),
      session("c", "pi", "/Users/me/api", "2026-11-21T10:00:00Z"),
      session("d", "pi", "/Users/me/web", "2026-11-23T10:00:00Z"),
    ])
    expect(tree.map((a) => a.agent)).toEqual(["pi", "claude"])
    expect(tree[0].projects.map((p) => p.name)).toEqual(["web", "api"])
    expect(tree[0].projects[0].sessions.map((s) => s.id)).toEqual(["d", "a"])
    expect(tree[0].count).toBe(3)
  })

  it("groups worktree sessions under the repository they check out", () => {
    expect(projectCwdOf("/Users/me/code/meshcall/.claude/worktrees/swift-client")).toBe("/Users/me/code/meshcall")
    expect(projectCwdOf("/Users/me/code/meshcall/.codex/worktrees/x/pkg")).toBe("/Users/me/code/meshcall")
    expect(projectCwdOf("/Users/me/code/meshcall")).toBe("/Users/me/code/meshcall")
    expect(isWorktreePath("/Users/me/code/meshcall/.claude/worktrees/swift-client")).toBe(true)
    expect(isWorktreePath("/Users/me/code/meshcall")).toBe(false)

    const tree = buildDeviceTree([
      session("a", "claude", "/Users/me/code/meshcall", "2026-11-20T10:00:00Z"),
      session("b", "claude", "/Users/me/code/meshcall/.claude/worktrees/swift-client", "2026-11-21T10:00:00Z"),
      session("c", "claude", "/Users/me/code/meshcall/.claude/worktrees/other/src", "2026-11-22T10:00:00Z"),
    ])
    expect(tree).toHaveLength(1)
    expect(tree[0].projects).toHaveLength(1)
    expect(tree[0].projects[0].cwd).toBe("/Users/me/code/meshcall")
    expect(tree[0].projects[0].name).toBe("meshcall")
    expect(tree[0].projects[0].sessions.map((s) => s.id)).toEqual(["c", "b", "a"])
  })

  it("groups agent-native project workspaces without changing their real cwd", () => {
    const root = "/home/me/.zcode/workspace/b2913dd4-8d63-4407-b61d-49fa5db63e58"
    const first = {
      ...session("z1", "zcode", "/home/me/.zcode/workspace/draft-one", "2026-12-20T10:00:00Z"),
      project_root: root,
      project_name: "工具汇总",
    }
    const second = {
      ...session("z2", "zcode", "/home/me/.zcode/workspace/draft-two", "2026-12-20T11:00:00Z"),
      project_root: root,
      project_name: "工具汇总",
    }
    const records = [{
      id: "p-tools",
      cwd: root,
      name: "工具汇总",
      pinned: false,
      sort_key: "a0",
      archived: false,
      manual: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-20T11:00:00Z",
    }]

    const groups = buildProjectGroups("dev1", [first, second], records)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ id: "p-tools", cwd: root, name: "工具汇总" })
    expect(groups[0].sessions.map((s) => s.id)).toEqual(["z2", "z1"])
    expect(groups[0].sessions.map((s) => s.cwd)).toEqual([
      "/home/me/.zcode/workspace/draft-two",
      "/home/me/.zcode/workspace/draft-one",
    ])
    expect(buildDeviceTree([first, second])[0].projects[0].name).toBe("工具汇总")

    // Older clients only know cwd + project records; the Connector's display cwd keeps them compatible.
    const legacyView = [first, second].map((s) => ({ ...s, cwd: root, project_root: undefined, project_name: undefined }))
    const legacyGroups = buildProjectGroups("dev1", legacyView, records)
    expect(legacyGroups).toHaveLength(1)
    expect(legacyGroups[0]).toMatchObject({ id: "p-tools", cwd: root, name: "工具汇总" })
    expect(legacyGroups[0].sessions.map((s) => s.cwd)).toEqual([root, root])
  })

  it("classifies missing-cwd and missing-path RPC errors without confusing agent_disabled", () => {
    const cwdMissing = new AapClientError("invalid_argument", "Working directory does not exist: /repo/.claude/worktrees/gone", {
      details: { reason: "cwd_not_found", cwd: "/repo/.claude/worktrees/gone" },
    })
    expect(isMissingCwdRpcError(cwdMissing)).toBe(true)
    expect(isMissingPathRpcError(cwdMissing)).toBe(true)

    const disabled = new AapClientError("not_found", "Agent claude is not enabled on this device", {
      details: { reason: "agent_disabled" },
    })
    expect(isMissingCwdRpcError(disabled)).toBe(false)
    expect(isMissingPathRpcError(disabled)).toBe(false)

    const terminalGone = new MeshCallError("not_found", "terminal not found: term_1", {
      details: { reason: "terminal_not_found" },
    })
    expect(isMissingCwdRpcError(terminalGone)).toBe(false)
    expect(isMissingPathRpcError(terminalGone)).toBe(false)

    const fsMissing = new MeshCallError("not_found", "no such file or directory: /repo/.claude/worktrees/gone", {
      details: { reason: "not_found" },
    })
    expect(isMissingCwdRpcError(fsMissing)).toBe(false)
    expect(isMissingPathRpcError(fsMissing)).toBe(true)

    const termMissing = new MeshCallError(ErrorCode.INVALID_ARGUMENT, "cwd does not exist: /repo/.claude/worktrees/gone")
    expect(isMissingCwdRpcError(termMissing)).toBe(true)
    expect(isMissingPathRpcError(termMissing)).toBe(true)
  })

  it("names projects by their last segment and home as ~", () => {
    expect(projectName("/Users/me/code/web/")).toBe("web")
    expect(projectName("/Users/me")).toBe("~")
    expect(projectName("/home/me")).toBe("~")
    expect(projectName("C:\\Users\\me\\repo")).toBe("repo")
    expect(tildePath("/Users/me/code")).toBe("~/code")
  })

  it("lists a device's projects once, most recent first", () => {
    const projects = deviceProjects(
      [session("a", "pi", "/x/one", "2026-11-20T00:00:00Z"), session("b", "codex", "/x/two", "2026-11-21T00:00:00Z"), session("c", "pi", "/x/one", "2026-11-22T00:00:00Z")],
      ["/x/three"]
    )
    expect(projects.map((p) => p.cwd)).toEqual(["/x/one", "/x/two", "/x/three"])
  })

  it("aligns deviceProjects with sidebar order, pinned priority, archived filtering, and empty auto records", () => {
    const records = [
      {
        id: "p-old-auto-empty",
        cwd: "/repo/stale-auto",
        name: "stale-auto",
        pinned: false,
        sort_key: "a0",
        archived: false,
        manual: false,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-25T00:00:00Z",
      },
      {
        id: "p-archived",
        cwd: "/repo/archived",
        name: "archived",
        pinned: false,
        sort_key: "a1",
        archived: true,
        manual: true,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-24T00:00:00Z",
      },
      {
        id: "p-active",
        cwd: "/repo/active",
        name: "Active Repo",
        pinned: false,
        sort_key: "a3",
        archived: false,
        manual: false,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-02T00:00:00Z",
      },
      {
        id: "p-pinned",
        cwd: "/repo/pinned",
        name: "Pinned Repo",
        pinned: true,
        sort_key: "a4",
        archived: false,
        manual: true,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z",
      },
      {
        id: "p-manual-empty",
        cwd: "/repo/manual-empty",
        name: "Manual Empty",
        pinned: false,
        sort_key: "a2",
        archived: false,
        manual: true,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-10T00:00:00Z",
      },
    ]
    const list = [
      session("s-arch", "codex", "/repo/archived", "2026-11-26T00:00:00Z", "d1"),
      session("s-act", "claude", "/repo/active", "2026-11-27T00:00:00Z", "d1"),
    ]
    const devices = [{ id: "d1", name: "Mac", presence: "online" as const }]

    const sidebarRecent = buildSidebarSections({
      devices,
      sessions: list,
      deviceProjectsMap: { d1: records },
      deviceSortModes: { d1: "recent" },
    })
    const recentOrder = deviceProjects(list, [], records, undefined, { deviceId: "d1", sortMode: "recent" })
    expect(recentOrder).toEqual([
      { cwd: "/repo/pinned", name: "Pinned Repo", pinned: true },
      { cwd: "/repo/manual-empty", name: "Manual Empty", pinned: undefined },
      { cwd: "/repo/active", name: "Active Repo", pinned: undefined },
    ])
    expect(recentOrder.map((p) => p.cwd)).toEqual(
      [...sidebarRecent.pinnedProjects, ...sidebarRecent.regularProjects].map((p) => p.cwd)
    )

    const sidebarManual = buildSidebarSections({
      devices,
      sessions: list,
      deviceProjectsMap: { d1: records },
      deviceSortModes: { d1: "manual" },
    })
    const manualOrder = deviceProjects(list, [], records, undefined, { deviceId: "d1", sortMode: "manual" })
    expect(manualOrder.map((p) => p.cwd)).toEqual([
      "/repo/pinned",
      "/repo/manual-empty",
      "/repo/active",
    ])
    expect(manualOrder.map((p) => p.cwd)).toEqual(
      [...sidebarManual.pinnedProjects, ...sidebarManual.regularProjects].map((p) => p.cwd)
    )

    // A project with an active/running session floats above idle & empty manual projects, matching sidebar.
    const runningList = [
      session("s-arch", "codex", "/repo/archived", "2026-11-26T00:00:00Z", "d1"),
      { ...session("s-act", "claude", "/repo/active", "2026-11-27T00:00:00Z", "d1"), state: "running" as const },
    ]
    const sidebarRunning = buildSidebarSections({
      devices,
      sessions: runningList,
      deviceProjectsMap: { d1: records },
      deviceSortModes: { d1: "recent" },
    })
    const runningOrder = deviceProjects(runningList, [], records, undefined, { deviceId: "d1", sortMode: "recent" })
    expect(runningOrder.map((p) => p.cwd)).toEqual([
      "/repo/pinned",
      "/repo/active",
      "/repo/manual-empty",
    ])
    expect(runningOrder.map((p) => p.cwd)).toEqual(
      [...sidebarRunning.pinnedProjects, ...sidebarRunning.regularProjects].map((p) => p.cwd)
    )
  })

  it("labels agents from the device first, then known names", () => {
    expect(agentLabel("claude")).toBe("Claude Code")
    expect(agentLabel("antigravity", [{ id: "antigravity", name: "Antigravity (Gemini)" }])).toBe("Antigravity (Gemini)")
    expect(agentLabel("mystery")).toBe("Mystery")
  })

  it("matches every word of a query", () => {
    expect(matchesQuery("web pi", "Fix login", "pi", "/Users/me/web")).toBe(true)
    expect(matchesQuery("web codex", "Fix login", "pi", "/Users/me/web")).toBe(false)
    expect(matchesQuery("  ", "anything")).toBe(true)
  })
})

describe("message author labels", () => {
  it("names the clients we know and hides this window's own", () => {
    expect(clientAuthorOf("local_client:desktop", "desktop")).toEqual({ name: { key: "conv.authorDesktop" }, own: true })
    expect(clientAuthorOf("local_client:desktop", "web")).toEqual({ name: { key: "conv.authorDesktop" }, own: false })
    expect(clientAuthorOf("local_client:web", "web")).toEqual({ name: { key: "conv.authorWeb" }, own: true })
    expect(clientAuthorOf("local_client:cli", "desktop")).toEqual({ name: { key: "conv.authorLocal" }, own: false })
    expect(clientAuthorOf("local_client", "web")).toEqual({ name: { key: "conv.authorLocal" }, own: false })
    expect(clientAuthorOf("local_admin", "desktop")).toEqual({ name: { key: "conv.authorLocalAdmin" }, own: true })
  })

  it("treats this window's client id as me and names other client ids generally", () => {
    expect(clientAuthorOf("cli_web_61b4a77b", "web", "cli_web_61b4a77b")?.own).toBe(true)
    expect(clientAuthorOf("cli_web_61b4a77b", "web", "cli_web_other")).toEqual({
      name: { key: "conv.authorOtherClient" },
      own: false,
    })
  })

  it("drops the principal prefix from an unknown client and leaves other authors alone", () => {
    expect(clientAuthorOf("local_client:foo", "desktop")).toEqual({ name: { text: "foo" }, own: false })
    expect(clientAuthorOf("user:42", "desktop")).toBeNull()
    expect(clientAuthorOf("e2e:abc", "web")).toBeNull()
  })
})

describe("AA v2-aligned cross-device sidebar sections", () => {
  const devs = [
    { id: "d1", name: "MacBook Pro", presence: "online" as const },
    { id: "d2", name: "Linux Box", presence: "online" as const },
    { id: "d3", name: "Unpaired Studio", presence: "online" as const },
  ]

  it("splits pinned projects & sessions without duplicating pinned sessions inside projects, and keeps unassigned sessions separate", () => {
    const sections = buildSidebarSections({
      devices: devs,
      sessions: [
        { ...session("s1", "codex", "/code/app", "2026-12-03T10:00:00Z", "d1"), pinned: true },
        session("s2", "claude", "/code/app", "2026-12-03T09:00:00Z", "d1"),
        session("s3", "codex", "/srv/api", "2026-12-03T11:00:00Z", "d2"),
        session("s4", "pi", "", "2026-12-03T08:00:00Z", "d1"),
        session("s5", "codex", "/secret", "2026-12-03T12:00:00Z", "d3"),
      ],
      deviceProjectsMap: {
        d1: [
          {
            id: "p-empty",
            cwd: "/code/new-folder",
            name: "New Folder",
            pinned: false,
            sort_key: "a0",
            archived: false,
            created_at: "2026-12-03T07:00:00Z",
            updated_at: "2026-12-03T07:00:00Z",
          },
          {
            id: "p-pinned",
            cwd: "/code/app",
            name: "App",
            pinned: true,
            sort_key: "a1",
            archived: false,
            created_at: "2026-12-03T06:00:00Z",
            updated_at: "2026-12-03T06:00:00Z",
          },
        ],
      },
      excludedDeviceIds: new Set(["d3"]),
    })

    expect(sections.pinnedProjects.map((p) => p.name)).toEqual(["App"])
    // s1 is pinned -> appears in pinnedSessions, NOT duplicated in App's sessions
    expect(sections.pinnedProjects[0]!.sessions.map((s) => s.id)).toEqual(["s2"])
    expect(sections.pinnedSessions.map((s) => s.id)).toEqual(["s1"])
    // Manually created empty folder floats to top, followed by inferred /srv/api; excluded d3 omitted
    expect(sections.regularProjects.map((p) => p.name)).toEqual(["New Folder", "api"])
    // Empty-cwd session lands in recentSessions
    expect(sections.recentSessions.map((s) => s.id)).toEqual(["s4"])
    expect(sections.hiddenByFilter).toBe(false)
  })

  it("filters by device and agent and reports hiddenByFilter when filter empties regularProjects", () => {
    const sections = buildSidebarSections({
      devices: devs.slice(0, 2),
      sessions: [session("s1", "codex", "/code/app", "2026-12-03T10:00:00Z", "d1")],
      deviceProjectsMap: {},
      filter: { deviceId: "d2", agent: "all" },
    })
    expect(sections.regularProjects).toEqual([])
    expect(sections.hiddenByFilter).toBe(true)
  })

  it("caps sessions while always keeping the currently active session visible", () => {
    const list = Array.from({ length: 12 }, (_, i) =>
      session(`s${i}`, "codex", "/code/app", `2026-12-03T00:${String(i).padStart(2, "0")}:00Z`, "d1")
    )
    const capped = capSidebarSessions(list, { expanded: false, activeKey: "d1:s10", limit: 8 })
    expect(capped.visible.map((s) => s.id)).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s10"])
    expect(capped.hiddenCount).toBe(3)
    const expanded = capSidebarSessions(list, { expanded: true, activeKey: "d1:s10", limit: 8 })
    expect(expanded.visible).toHaveLength(12)
    expect(expanded.hiddenCount).toBe(0)
  })

  it("identifies remote encrypted devices (paired or unpaired) while keeping local Desktop devices on Page 1", () => {
    expect(isRemoteEncryptedDevice({ id: "enc-unpaired", mode_hint: "encrypted" })).toBe(true)
    expect(isRemoteEncryptedDevice({ id: "enc-paired", mode_hint: "encrypted" }, { hasTrust: true })).toBe(true)
    expect(isRemoteEncryptedDevice({ id: "pinned-downgrade", mode_hint: "normal" }, { hasTrust: true })).toBe(true)
    expect(isRemoteEncryptedDevice({ id: "normal-remote", mode_hint: "normal" })).toBe(false)
    expect(isRemoteEncryptedDevice({ id: "local-enc", mode_hint: "encrypted", is_local: true })).toBe(false)
    expect(
      isRemoteEncryptedDevice({ id: "local-enc-fn", mode_hint: "encrypted" }, { isLocalDevice: (id) => id === "local-enc-fn" })
    ).toBe(false)
  })

  it("excludes paired remote encrypted devices from Page 1 while rendering full sections on Page 2", () => {
    const encDev = { id: "d-enc", name: "Studio Linux", presence: "online" as const, mode_hint: "encrypted" as const }
    const normDev = { id: "d-norm", name: "MacBook", presence: "online" as const, mode_hint: "normal" as const }
    const allDevs = [normDev, encDev]
    const allSessions = [
      session("n1", "codex", "/code/web", "2026-12-03T10:00:00Z", "d-norm"),
      { ...session("e1", "codex", "/srv/sec", "2026-12-03T11:00:00Z", "d-enc"), pinned: true },
      session("e2", "claude", "/srv/sec", "2026-12-03T10:30:00Z", "d-enc"),
      session("e3", "pi", "", "2026-12-03T09:00:00Z", "d-enc"),
    ]
    const projectsMap = {
      "d-enc": [
        {
          id: "p-enc",
          cwd: "/srv/sec",
          name: "Secret Repo",
          pinned: true,
          sort_key: "a0",
          archived: false,
          created_at: "2026-12-03T08:00:00Z",
          updated_at: "2026-12-03T08:00:00Z",
        },
      ],
    }

    const page1Excluded = new Set(
      allDevs.filter((d) => isRemoteEncryptedDevice(d, { hasTrust: d.id === "d-enc" })).map((d) => d.id)
    )
    const page1 = buildSidebarSections({
      devices: allDevs,
      sessions: allSessions,
      deviceProjectsMap: projectsMap,
      excludedDeviceIds: page1Excluded,
    })
    expect(page1.pinnedProjects).toEqual([])
    expect(page1.pinnedSessions).toEqual([])
    expect(page1.regularProjects.map((p) => p.deviceId)).toEqual(["d-norm"])
    expect(page1.recentSessions).toEqual([])

    const page2 = buildSidebarSections({
      devices: [encDev],
      sessions: allSessions.filter((s) => s.device_id === encDev.id),
      deviceProjectsMap: projectsMap,
    })
    expect(page2.pinnedProjects.map((p) => p.name)).toEqual(["Secret Repo"])
    expect(page2.pinnedProjects[0]!.sessions.map((s) => s.id)).toEqual(["e2"])
    expect(page2.pinnedSessions.map((s) => s.id)).toEqual(["e1"])
    expect(page2.recentSessions.map((s) => s.id)).toEqual(["e3"])
  })
})

describe("local workbench preferences", () => {
  it("toggles list entries", () => {
    expect(toggleIn(["a"], "b")).toEqual(["a", "b"])
    expect(toggleIn(["a", "b"], "a")).toEqual(["b"])
    expect(toggleIn(["a"], "a", true)).toEqual(["a"])
  })

  it("remembers the last start per device", () => {
    const first = rememberStart(null, "d1", "pi", "/x")
    const second = rememberStart(first, "d2", "codex")
    expect(second).toMatchObject({ deviceId: "d2", agent: "codex" })
    expect(second.agentByDevice).toEqual({ d1: "pi", d2: "codex" })
    expect(second.cwdByDevice).toEqual({ d1: "/x" })
    // Starting in the home directory makes it the default again.
    expect(rememberStart(second, "d1", "pi", null).cwdByDevice).toEqual({})
  })

  it("immediately persists individual /new picks (device, agent, directory, and config options) without creating a session", () => {
    const s1 = rememberStartSelection(null, { deviceId: "d1" })
    expect(s1.deviceId).toBe("d1")

    const s2 = rememberStartSelection(s1, { deviceId: "d1", agent: "claude" })
    expect(s2.agentByDevice).toEqual({ d1: "claude" })

    const s3 = rememberStartSelection(s2, { deviceId: "d1", cwd: "/repo/app" })
    expect(s3.cwdByDevice).toEqual({ d1: "/repo/app" })

    // Legacy `configByDeviceAgent` from older builds is dropped so Connector remains the single SSOT.
    const withLegacy = { ...s3, configByDeviceAgent: { "d1:claude": { model: "old", mode: "bypassPermissions" } } }
    const s4 = rememberStartSelection(withLegacy, { deviceId: "d2", agent: "codex" })
    expect(s4.deviceId).toBe("d2")
    expect(s4.agentByDevice).toEqual({ d1: "claude", d2: "codex" })
    expect(s4.cwdByDevice).toEqual({ d1: "/repo/app" })
    expect(s4.configByDeviceAgent).toBeUndefined()

    // Clearing directory to null persists temporary chat mode cleanly.
    const s5 = rememberStartSelection(s4, { deviceId: "d1", cwd: null })
    expect(s5.cwdByDevice).toEqual({})

    // Full rememberStart updates cwd cleanly without persisting selections.
    const s6 = rememberStart(s5, "d1", "claude", "/repo/next")
    expect(s6.cwdByDevice).toEqual({ d1: "/repo/next" })
    expect(s6.configByDeviceAgent).toBeUndefined()
  })
})

describe("unified diff content lines that look like headers", () => {
  it("keeps removed and added lines starting with -- and ++ inside a hunk", () => {
    const [file] = parseUnifiedDiff(
      ["diff --git a/q.sql b/q.sql", "--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,2 @@", "--- old comment", "+++ new comment", " select 1;"].join("\n")
    )
    expect(file.deletions).toBe(1)
    expect(file.additions).toBe(1)
    expect(file.lines.map((l) => l.kind)).toEqual(["hunk", "del", "add", "same"])
  })
})

describe("attachment transfer planning (client-experience-proposal §3.2)", () => {
  it("sends files up to the device's RPC cap directly", () => {
    expect(planTransfer(8 * MiB, { rpcMaxBytes: 8 * MiB, quota: quota() })).toEqual({ kind: "rpc" })
    expect(planTransfer(2 * MiB, { rpcMaxBytes: 1 * MiB, quota: quota() })).toEqual({ kind: "drive" })
  })

  it("falls back to the control plane hint, then 10 MiB", () => {
    expect(rpcCap({ quota: quota({ rpc_direct_max_bytes: 4 * MiB }) })).toBe(4 * MiB)
    expect(rpcCap({})).toBe(10 * MiB)
  })

  it("checks drive limits when the file is picked", () => {
    expect(planTransfer(11 * MiB, { quota: null })).toMatchObject({ kind: "reject", reason: "drive_disabled" })
    expect(planTransfer(11 * MiB, { quota: quota({ enabled: false }) })).toMatchObject({ kind: "reject", reason: "drive_disabled" })
    expect(planTransfer(200 * MiB, { quota: quota() })).toMatchObject({ kind: "reject", reason: "too_large", limit: 100 * MiB })
    expect(planTransfer(50 * MiB, { quota: quota({ remaining_bytes: 10 * MiB }) })).toMatchObject({ kind: "reject", reason: "quota" })
    expect(planTransfer(0, { quota: quota() })).toMatchObject({ kind: "reject", reason: "empty" })
  })

  it("recognises a Connector without fetch_drive_file", () => {
    expect(isUnimplemented({ code: "method_not_found" })).toBe(true)
    expect(isUnimplemented({ code: "unimplemented" })).toBe(true)
    expect(isUnimplemented({ code: "internal" })).toBe(false)
  })

  it("encodes keys as base64url without padding", () => {
    const key = bytesToBase64Url(new Uint8Array(32).fill(255))
    expect(key).toHaveLength(43)
    expect(key).not.toMatch(/[+/=]/)
  })
})

describe("unified diff parsing", () => {
  it("splits files and counts lines", () => {
    const files = parseUnifiedDiff(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "index 1..2 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1,2 +1,2 @@",
        " keep",
        "-old",
        "+new",
        "+more",
        "diff --git a/new.md b/new.md",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/new.md",
        "@@ -0,0 +1 @@",
        "+hello",
      ].join("\n")
    )
    expect(files).toHaveLength(2)
    expect(files[0]).toMatchObject({ path: "src/a.ts", additions: 2, deletions: 1, status: "modified" })
    expect(files[1]).toMatchObject({ path: "new.md", additions: 1, status: "added" })
    expect(files[0].lines.map((l) => l.kind)).toEqual(["hunk", "same", "del", "add", "add"])
  })
})

describe("titleFromMessage", () => {
  it("takes the first non-empty line, collapsed", () => {
    expect(titleFromMessage("\n\n  修一下   登录跳转  \n后面的内容")).toBe("修一下 登录跳转")
  })
  it("cuts long text by characters, not bytes", () => {
    const title = titleFromMessage("一".repeat(50), 40)
    expect(title).toBe(`${"一".repeat(40)}…`)
  })
  it("gives nothing for empty text", () => {
    expect(titleFromMessage("  \n ")).toBeUndefined()
  })
})

describe("options picked before the conversation exists (prepare)", () => {
  const config: ConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      current: "a",
      options: [
        { value: "a", name: "A" },
        { value: "b", name: "B" },
      ],
    },
    { id: "thinking", name: "Thinking", category: "thought_level", current: "high", options: [{ value: "off", name: "off" }, { value: "high", name: "high" }] },
  ]

  it("shows picks in place of the agent's defaults, ignoring values the agent does not offer", () => {
    const shown = withPicks(config, { model: "b", thinking: "max", unknown: "x" })
    expect(shown.map((o) => o.current)).toEqual(["b", "high"])
    expect(config[0]!.current).toBe("a")
  })

  it("sends only what differs from the started agent", () => {
    expect(changedPicks(config, withPicks(config, { model: "b", thinking: "high" }))).toEqual({ model: "b" })
    expect(changedPicks(config, config)).toEqual({})
  })
})

describe("agent arguments as one line (splitArgs / joinArgs)", () => {
  it("splits like a shell", () => {
    expect(splitArgs("-y @openma/pi-acp --quiet-startup")).toEqual(["-y", "@openma/pi-acp", "--quiet-startup"])
    expect(splitArgs(`--name "two words" 'it''s' a\\ b ""`)).toEqual(["--name", "two words", "its", "a b", ""])
    expect(splitArgs("   ")).toEqual([])
  })

  it("writes back what it reads", () => {
    for (const args of [["-y", "pkg"], ["two words", "it's", "", "a\\b", 'say "hi"']]) {
      expect(splitArgs(joinArgs(args))).toEqual(args)
    }
  })
})

describe("tool output as text (outputText)", () => {
  it("shows an MCP tool result's text blocks instead of its JSON", () => {
    const result = {
      content: [
        { type: "text", text: "# Title" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        { type: "text", text: "body" },
      ],
      structuredContent: "# Title",
    }
    expect(outputText(result)).toBe("# Title\nbody")
  })

  it("keeps the other shapes as before", () => {
    expect(outputText({ stdout: "ok" })).toBe("ok")
    expect(outputText({ exit_code: 0 })).toBe("")
    expect(outputText({ content: [] })).toBe('{\n  "content": []\n}')
  })
})

describe("agents of a device", () => {
  it("are listed by name, installed or not, whatever their case", () => {
    const names = ["goose", "Claude Code", "Grok Build", "Amp", "cline", "Agent 10", "Agent 9"]
    expect(names.map((name) => ({ id: name, name })).sort(byName).map((a) => a.name)).toEqual([
      "Agent 9",
      "Agent 10",
      "Amp",
      "Claude Code",
      "cline",
      "goose",
      "Grok Build",
    ])
    // Same name: their ids decide, so the order does not change between reads.
    expect([{ id: "b", name: "Pi" }, { id: "a", name: "pi" }].sort(byName).map((a) => a.id)).toEqual(["a", "b"])
  })

  const entry = (id: string, patch: Partial<AgentEntry> = {}): AgentEntry => ({
    id,
    name: id,
    builtin: true,
    enabled: true,
    command: id,
    args: [],
    env_keys: [],
    customized: false,
    running: 0,
    busy: 0,
    ...patch,
  })
  const job = (state: AgentInstallJob["state"]): AgentEntry["install"] => ({
    methods: [],
    job: { method: "script", command: "install", state, started_at: "2026-11-24T10:00:00Z", output: "" },
  })

  it("are there, or apart from them can be installed, each by name", () => {
    const listed = (e: AgentEntry | null, id = e?.id ?? ""): ListedAgent => ({
      id,
      name: id,
      entry: e,
      installed: isInstalled(e),
      enabled: true,
      running: false,
      count: 0,
    })
    const { usable, more } = splitAgents([
      listed(entry("pi", { installed: true, builtin: true, install: { methods: [] } })),
      listed(entry("kimi", { installed: false, builtin: true, install: { methods: [] } })),
      listed(entry("amp", { installed: false, builtin: true, install: { methods: [] } })),
      // Uninstalled built-in agent on Windows whose platform has no install commands (even if install is omitted).
      listed(entry("goose", { installed: false, builtin: true })),
      // Its own program is there, only what starts it is not.
      listed(entry("codex", { installed: false, builtin: true, missing: "npx", install: { methods: [] } })),
      // Added by the user, and its command is gone: theirs to put right, not one to install.
      listed(entry("custom-mine", { installed: false, builtin: false, custom: true })),
      // A Connector that does not manage agents.
      listed(null, "claude"),
    ])
    expect(usable.map((a) => a.id)).toEqual(["claude", "codex", "custom-mine", "pi"])
    expect(more.map((a) => a.id)).toEqual(["amp", "goose", "kimi"])
  })

  it("are news once installed, or when their install ended without them", () => {
    const before = [
      entry("a", { installed: false, install: job("running") }),
      entry("b", { installed: false, install: job("running") }),
      entry("c", { installed: false, install: job("waiting") }),
      entry("d", { installed: false }),
      entry("e", { installed: true }),
      entry("f", { installed: false, install: job("failed") }),
      entry("g", { installed: false, install: job("running") }),
    ]
    const now = [
      entry("a", { installed: true, install: job("succeeded") }),
      entry("b", { installed: false, install: job("failed") }),
      entry("c", { installed: false, install: job("cancelled") }),
      // In a terminal, say.
      entry("d", { installed: true }),
      entry("e", { installed: true }),
      entry("f", { installed: false, install: job("failed") }),
      // Its command ended well, but the program is not there.
      entry("g", { installed: false, install: job("succeeded") }),
      entry("new", { installed: true }),
    ]
    expect(installNews(before, now).map((n) => `${n.kind} ${n.entry.id}`)).toEqual(["installed a", "failed b", "installed d", "failed g"])
    expect(installNews(now, now)).toEqual([])
  })

  it("have marks that fill a square box", () => {
    expect(Object.keys(AGENT_MARKS).sort()).toEqual([
      "amp", "antigravity", "auggie", "claude", "codebuddy", "codex", "copilot", "cursor", "devin", "dirac", "droid", "dsh", "goose",
      "grok", "junie", "kilo", "kimi", "minimax", "omp", "opencode", "pi", "qoder", "qwen", "vibe", "vtcode", "workbuddy", "zcode",
    ])
    for (const [id, mark] of Object.entries(AGENT_MARKS)) {
      const [, , width, height] = mark.viewBox.split(" ").map(Number)
      expect(width, id).toBe(height)
      expect(mark.shapes.length, id).toBeGreaterThan(0)
    }
    expect(agentLabel("minimax")).toBe("MiniMax Code")
    expect(agentLabel("mcode")).toBe("MiniMax Code")
    expect(agentLabel("omp")).toBe("Oh My Pi")
    expect(agentLabel("oh-my-pi")).toBe("Oh My Pi")
    expect(agentLabel("ohmypi")).toBe("Oh My Pi")
    expect(resolveAgentMarkForNotification("omp")).toBe(AGENT_MARKS.omp)
    expect(resolveAgentMarkForNotification("oh-my-pi")).toBe(AGENT_MARKS.omp)
    expect(resolveAgentMarkForNotification("ohmypi")).toBe(AGENT_MARKS.omp)
    expect(agentLabel("codebuddy")).toBe("CodeBuddy")
    expect(agentLabel("codebuddy-code")).toBe("CodeBuddy")
    expect(agentLabel("cbc")).toBe("CodeBuddy")
    expect(resolveAgentMarkForNotification("codebuddy")).toBe(AGENT_MARKS.codebuddy)
    expect(resolveAgentMarkForNotification("codebuddy-code")).toBe(AGENT_MARKS.codebuddy)
    expect(resolveAgentMarkForNotification("cbc")).toBe(AGENT_MARKS.codebuddy)
    expect(agentLabel("workbuddy")).toBe("WorkBuddy")
    expect(agentLabel("wb")).toBe("WorkBuddy")
    expect(agentLabel("zcode")).toBe("ZCode")
    expect(agentLabel("zcode-cli")).toBe("ZCode")
    expect(agentLabel("zcodecli")).toBe("ZCode")
    expect(agentLabel("z-code")).toBe("ZCode")
    expect(resolveAgentMarkForNotification("zcode")).toBe(AGENT_MARKS.zcode)
    expect(resolveAgentMarkForNotification("zcode-cli")).toBe(AGENT_MARKS.zcode)
    expect(resolveAgentMarkForNotification("zcodecli")).toBe(AGENT_MARKS.zcode)
    expect(resolveAgentMarkForNotification("z-code")).toBe(AGENT_MARKS.zcode)
  })

  it("maps empty login arrays (interactive CLI sign-in like CodeBuddy) to a terminal sign-in method", () => {
    const base = {
      agent_id: "codebuddy",
      name: "CodeBuddy",
      kind: "builtin" as const,
      protocol: "acp" as const,
      enabled: true,
      status: "running" as const,
      sleeping: false,
      restart_required: false,
      last_error: null,
      protocol_version: 1,
      started_at: null,
      provider_id: null,
      session_count: 0,
      installed: true,
      program: "/usr/local/bin/codebuddy",
      missing: null,
      version: "2.191.1",
      website: "https://www.codebuddy.ai/cli",
      login: [] as string[],
      install_methods: [],
      customized: false,
      can_sign_out: false,
      scratch_dirs: ["~/.codebuddy"],
      default_scratch_dirs: ["~/.codebuddy"],
      agy_app_data_dir: null,
      usage_supported: false,
      cc_switch_supported: false,
    }
    const interactive = mapGeneratedAgentToEntry(base)
    expect(interactive.sign_in).toEqual([{ id: "aa:program", name: "CodeBuddy", kind: "terminal" }])

    const withArgs = mapGeneratedAgentToEntry({ ...base, login: ["login"] })
    expect(withArgs.sign_in).toEqual([{ id: "aa:program", name: "login", kind: "terminal" }])

    const none = mapGeneratedAgentToEntry({ ...base, login: null })
    expect(none.sign_in).toBeUndefined()
  })

  it("count as installed when a Connector does not say", () => {
    expect(isInstalled({})).toBe(true)
    expect(isInstalled(null)).toBe(true)
    expect(isInstalled({ installed: false })).toBe(false)
  })

  it("are followed while an install waits or runs, and offered the first method that can run", () => {
    expect((["waiting", "running", "succeeded", "failed", "cancelled"] as const).filter((state) => isInstalling({ state }))).toEqual([
      "waiting",
      "running",
    ])
    expect(isInstalling(undefined)).toBe(false)
    const methods = [
      { id: "npm", command: "npm install -g x", available: false, needs: "npm" },
      { id: "brew", command: "brew install x", available: true, needs: "brew" },
    ]
    expect(preferredMethod({ install: { methods } })).toBe("brew")
    expect(preferredMethod({ install: { methods: methods.slice(0, 1) } })).toBe("npm")
    expect(preferredMethod({})).toBeUndefined()
  })

  it("take http(s) gateways only, and send a saved key to no other host", () => {
    for (const url of ["https://gw.example.com", "http://127.0.0.1:4000/v1"]) expect(isGatewayUrl(url), url).toBe(true)
    for (const url of ["", "gw.example.com", "ftp://gw.example.com", "https://a:b@gw.example.com", "https://gw.example.com?x", "https://gw.example.com#x"]) {
      expect(isGatewayUrl(url), url).toBe(false)
    }
    expect(keepsGatewayKey("https://gw.example.com", "https://gw.example.com/v1")).toBe(true)
    for (const url of ["http://gw.example.com", "https://gw.example.com:8443", "https://other.example.com", "gw.example.com"]) {
      expect(keepsGatewayKey("https://gw.example.com", url), url).toBe(false)
    }
    expect(keepsGatewayKey(undefined, "https://gw.example.com")).toBe(false)
  })
})

describe("signing in to an agent", () => {
  const refused = (details: Record<string, unknown>) =>
    new MeshCallError("failed_precondition", "could not start Cursor: Authentication required", { details: { reason: "agent_auth_required", ...details } })
  const t = (key: string, values: Record<string, string>) => `${key}:${Object.values(values).join("|")}`

  it("reads the ways the device offers, and leaves out what an older Connector sent", () => {
    const needed = signInNeeded(
      refused({
        agent_message: "Run 'agent login'.",
        auth_methods: [{ id: "cursor_login", name: "Cursor Login", kind: "agent" }, { id: "aa:program", name: "cursor-agent login", kind: "terminal" }, { id: "old", name: "Old" }],
      })
    )
    expect(needed?.methods.map((m) => m.id)).toEqual(["cursor_login", "aa:program"])
    expect(signInText(t, "Cursor", needed)).toBe("agentSignIn.needed:Cursor")
    expect(signInNeeded(new MeshCallError("unavailable", "x", { details: { reason: "agent_start_failed" } }))).toBeNull()
  })

  it("with nothing to sign in with here, says what the agent said", () => {
    const needed = signInNeeded(refused({ agent_message: "Run `mcode login` and try again.", auth_methods: [{ id: "x", name: "X" }] }))
    expect(signInText(t, "MiniMax", needed)).toBe("agentSignIn.neededSays:MiniMax|Run `mcode login` and try again.")
    expect(signInText(t, "MiniMax", signInNeeded(refused({})))).toBe("agentSignIn.needed:MiniMax")
  })
})

describe("local-first sidebar pruning, manual sort, and offline prefs", () => {
  it("prunes sessions belonging to unknown devices and enables singleDeviceManual when one visible device uses manual sort", () => {
    const devices = [
      { id: "dev-local", name: "This Computer", presence: "online" as const },
      { id: "dev-enc", name: "Encrypted Box", presence: "online" as const },
    ]
    const projectsMap = {
      "dev-local": [
        {
          id: "p1",
          cwd: "/tmp/proj-1",
          name: "First Manual",
          pinned: false,
          sort_key: "a0",
          archived: false,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T01:00:00Z",
        },
        {
          id: "p2",
          cwd: "/tmp/proj-2",
          name: "Second Manual",
          pinned: false,
          sort_key: "b0",
          archived: false,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T05:00:00Z",
        },
      ],
    }
    const res = buildSidebarSections({
      devices,
      sessions: [
        session("ghost-1", "codex", "/tmp/ghost", "2026-12-04T00:00:00Z", "dev-vanished"),
        session("ghost-pin", "codex", "", "2026-12-04T00:00:00Z", "dev-vanished"),
      ],
      deviceProjectsMap: projectsMap,
      deviceSortModes: { "dev-local": "manual" },
      excludedDeviceIds: new Set(["dev-enc"]),
    })

    // Unknown device sessions never leak into projects or recent
    expect(res.recentSessions).toEqual([])
    expect(res.regularProjects.map((p) => p.name)).toEqual(["First Manual", "Second Manual"])
  })

  it("classifies per-agent scratch subdirectories and AA workspaces into Recent instead of Projects", () => {
    expect(isPathWithin("/Users/alice/Documents/Codex/2026-10-09/chat", "~/Documents/Codex")).toBe(true)
    expect(isPathWithin("/Users/alice/Documents/Codex-Pro/repo", "~/Documents/Codex")).toBe(false)
    expect(isPathWithin("/Users/alice/code/app", "~")).toBe(false)
    expect(isPathWithin("/Users/alice/code/app", "/")).toBe(false)

    const d = { id: "d1", name: "Mac", presence: "online" as const }
    const tempContext = {
      deviceScratchRoots: { d1: "/Users/alice/.agents-anywhere/workspaces" },
      deviceAgentScratchDirs: {
        d1: {
          codex: ["/Users/alice/Documents/Codex", "/Users/alice/.codex"],
          antigravity: ["/Users/alice/.gemini/antigravity"],
          custom: [],
        },
      },
    }
    const sRepo = session("s-repo", "codex", "/Users/alice/code/app", "2026-12-04T10:00:00Z", "d1")
    const sCodexTemp = session("s-codex-temp", "codex", "/Users/alice/Documents/Codex/2026-10-09/new-chat", "2026-12-04T11:00:00Z", "d1")
    const sAaTemp = session("s-aa-temp", "claude", "/Users/alice/.agents-anywhere/workspaces/2026-12-04/abcd1234", "2026-12-04T12:00:00Z", "d1")
    const sAgyTemp = session("s-agy-temp", "antigravity", "/Users/alice/.gemini/antigravity/scratch/x", "2026-12-04T09:00:00Z", "d1")
    const sExplicitKept = session("s-kept", "codex", "/Users/alice/.codex/skills/my-skill", "2026-12-04T08:00:00Z", "d1")
    const sCustomCleared = session("s-custom", "custom", "/Users/alice/Documents/Codex/other", "2026-12-04T07:00:00Z", "d1")

    const records = [
      {
        id: "p-auto-scratch",
        cwd: sCodexTemp.cwd,
        name: "new-chat",
        pinned: false,
        sort_key: "a0",
        archived: false,
        manual: false,
        created_at: "2026-12-04T11:00:00Z",
        updated_at: "2026-12-04T11:00:00Z",
      },
      {
        id: "p-explicit",
        cwd: sExplicitKept.cwd,
        name: "My Skill",
        pinned: false,
        sort_key: "a1",
        archived: false,
        manual: true,
        created_at: "2026-12-04T08:00:00Z",
        updated_at: "2026-12-04T08:00:00Z",
      },
    ]

    expect(isTemporarySession(sCodexTemp, tempContext)).toBe(true)
    expect(isTemporarySession(sAaTemp, tempContext)).toBe(true)
    expect(isTemporarySession(sAgyTemp, tempContext)).toBe(true)
    expect(isTemporarySession(sRepo, tempContext)).toBe(false)
    expect(isTemporarySession(sCustomCleared, tempContext)).toBe(false)

    // A worktree is a checkout of its repository: its sessions belong to the repository, never to temporary
    // conversations. The OS temp directory is throwaway, whoever the agent is and whatever the device knows.
    const sWorktree = session(
      "s-worktree",
      "claude",
      "/Users/alice/code/meshcall/.claude/worktrees/swift-client",
      "2026-12-04T13:00:00Z",
      "d1"
    )
    expect(isTemporarySession(sWorktree)).toBe(false)
    expect(isTemporarySession(session("s-worktree-tmp", "claude", "/private/tmp/x/.codex/worktrees/w", "2026-12-04T13:00:00Z", "d1"))).toBe(true)
    const sTemp = session("s-temp", "claude", "/private/var/folders/xy/T/aa-claude-e2e", "2026-12-04T14:00:00Z", "d1")
    const sPrivateTmp = session("s-private-tmp", "claude", "/private/tmp/aa-live-web-connector", "2026-12-04T14:30:00Z", "d1")
    expect(isTemporarySession(sTemp)).toBe(true)
    expect(isTemporarySession(sPrivateTmp)).toBe(true)
    expect(isTemporarySession(session("s-repo2", "claude", "/Users/alice/code/app", "2026-12-04T15:00:00Z", "d1"))).toBe(false)

    const allSessions = [sRepo, sCodexTemp, sAaTemp, sAgyTemp, sExplicitKept, sCustomCleared]
    const sections = buildSidebarSections({
      devices: [d],
      sessions: allSessions,
      deviceProjectsMap: { d1: records },
      tempContext,
    })
    expect(sections.regularProjects.map((p) => p.cwd).toSorted()).toEqual(
      [sRepo.cwd, sExplicitKept.cwd, sCustomCleared.cwd].toSorted()
    )
    expect(sections.recentSessions.map((s) => s.id)).toEqual(["s-aa-temp", "s-codex-temp", "s-agy-temp"])

    const devGroups = buildProjectGroups("d1", allSessions, records, "recent", undefined, tempContext)
    expect(devGroups.map((g) => g.cwd).toSorted()).toEqual(
      [sRepo.cwd, sExplicitKept.cwd, sCustomCleared.cwd].toSorted()
    )

    const pickerRecent = deviceProjects(allSessions, [], records, tempContext)
    expect(pickerRecent.map((p) => p.cwd).toSorted()).toEqual(
      [sRepo.cwd, sExplicitKept.cwd, sCustomCleared.cwd].toSorted()
    )

    // Unified canonical project resolution: worktrees collapse into their parent repository, trailing slashes
    // merge, and stale auto records for throwaway / worktree / empty folders never leak into Device Overview,
    // Device Conversations, Sidebar, or the folder picker.
    expect(resolveProjectCwd("/Users/alice/code/app/.claude/worktrees/fix-1", { deviceId: "d1", tempContext })).toBe(
      "/Users/alice/code/app"
    )
    expect(resolveProjectCwd("/Users/alice/code/app/", { deviceId: "d1", tempContext })).toBe("/Users/alice/code/app")
    expect(resolveProjectCwd("/private/tmp/aa-live-web-connector", { deviceId: "d1", tempContext })).toBeNull()
    expect(
      resolveProjectCwd("/private/var/folders/xy/T/aa-claude-e2e/.claude/worktrees/w1", { deviceId: "d1", tempContext })
    ).toBeNull()

    const noisyRecords = [
      ...records,
      {
        id: "p-worktree-stale",
        cwd: "/Users/alice/code/app/.claude/worktrees/fix-1",
        name: "fix-1",
        pinned: false,
        sort_key: "z1",
        archived: false,
        manual: false,
        created_at: "2026-12-04T09:00:00Z",
        updated_at: "2026-12-04T09:00:00Z",
      },
      {
        id: "p-tmp-stale",
        cwd: "/private/tmp/aa-live-web-connector",
        name: "aa-live-web-connector",
        pinned: false,
        sort_key: "z2",
        archived: false,
        manual: false,
        created_at: "2026-12-04T09:00:00Z",
        updated_at: "2026-12-04T09:00:00Z",
      },
      {
        id: "p-empty-auto",
        cwd: "/Users/alice/code/deleted-auto",
        name: "deleted-auto",
        pinned: false,
        sort_key: "z3",
        archived: false,
        manual: false,
        created_at: "2026-12-04T09:00:00Z",
        updated_at: "2026-12-04T09:00:00Z",
      },
    ]
    const sRepoMain = session("s-app-main", "claude", "/Users/alice/code/app/", "2026-12-04T15:00:00Z", "d1")
    const sRepoWt = session(
      "s-app-wt",
      "claude",
      "/Users/alice/code/app/.claude/worktrees/fix-1",
      "2026-12-04T16:00:00Z",
      "d1"
    )
    const combinedSessions = [sRepoMain, sRepoWt, sTemp, sPrivateTmp]

    const canonicalDevGroups = buildProjectGroups("d1", combinedSessions, noisyRecords, "recent", undefined, tempContext)
    const appGroup = canonicalDevGroups.find((g) => g.cwd === "/Users/alice/code/app")
    expect(appGroup).toBeDefined()
    expect(appGroup?.name).toBe("app")
    expect(appGroup?.sessions.map((s) => s.id)).toEqual(["s-app-wt", "s-app-main"])
    expect(canonicalDevGroups.some((g) => g.cwd.includes("worktrees") || g.cwd.includes("/tmp") || g.cwd.includes("deleted-auto"))).toBe(
      false
    )

    const canonicalSidebar = buildSidebarSections({
      devices: [d],
      sessions: combinedSessions,
      deviceProjectsMap: { d1: noisyRecords },
      tempContext,
    })
    const sidebarApp = canonicalSidebar.regularProjects.find((g) => g.cwd === "/Users/alice/code/app")
    expect(sidebarApp?.sessions.map((s) => s.id)).toEqual(["s-app-wt", "s-app-main"])
    expect(canonicalSidebar.regularProjects.some((g) => g.cwd.includes("worktrees") || g.cwd.includes("/tmp"))).toBe(false)
    expect(canonicalSidebar.recentSessions.map((s) => s.id).toSorted()).toEqual(["s-private-tmp", "s-temp"])

    const canonicalPicker = deviceProjects(combinedSessions, [], noisyRecords, tempContext)
    expect(canonicalPicker.some((p) => p.cwd === "/Users/alice/code/app")).toBe(true)
    expect(canonicalPicker.some((p) => p.cwd.includes("worktrees") || p.cwd.includes("/tmp") || p.cwd.includes("deleted-auto"))).toBe(
      false
    )
  })

  it("persists local workbench preferences under local::offline namespace", () => {
    const store = new Map<string, string>()
    const origWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    try {
      updateLocalPrefs("local::offline", {
        panel: { open: true, tabs: [{ id: "diff", kind: "diff" }], active: "diff" },
      })
      const saved = JSON.parse(store.get("aa-v3.workbench.local::offline") ?? "{}") as {
        panel?: { open: boolean; tabs: { id: string; kind: string }[]; active: string | null }
      }
      expect(saved.panel).toEqual({ open: true, tabs: [{ id: "diff", kind: "diff" }], active: "diff" })
    } finally {
      ;(globalThis as { window?: unknown }).window = origWindow
    }
  })

  it("migrates a panel saved before tabs (one tab id) to a tab set", () => {
    const store = new Map<string, string>()
    const origWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    try {
      store.set(
        "aa-v3.workbench.legacy-tabs",
        JSON.stringify({ pins: [], lastStart: null, panel: { open: true, tab: "plan" } })
      )
      updateLocalPrefs("legacy-tabs", {})
      const saved = JSON.parse(store.get("aa-v3.workbench.legacy-tabs") ?? "{}") as {
        panel?: { open: boolean; tabs: { id: string; kind: string }[]; active: string | null }
      }
      expect(saved.panel).toEqual({ open: true, tabs: [{ id: "blank:home", kind: "blank" }], active: "blank:home" })
    } finally {
      ;(globalThis as { window?: unknown }).window = origWindow
    }
  })
})

describe("a diff, for the highlighter", () => {
  const [file] = parseUnifiedDiff(
    [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,3 @@",
      " const a = `one",
      "-two`",
      "+2`",
      " export { a }",
      "@@ -9 +9,2 @@",
      " x",
      "+y",
    ].join("\n")
  )
  it("is the old version (unchanged and removed lines) and the new one (unchanged and added lines)", () => {
    expect(diffSides(file.lines)).toEqual({ old: "const a = `one\ntwo`\nexport { a }\nx", new: "const a = `one\n2`\nexport { a }\nx\ny" })
  })
  it("gives each line the highlighted line of its version, and hunk headers their text", () => {
    const old = ["O0", "O1", "O2", "O3"]
    const now = ["N0", "N1", "N2", "N3", "N4"]
    expect(mergeDiffSides(file.lines, old, now)).toEqual(["@@ -1,3 +1,3 @@", "N0", "O1", "N1", "N2", "@@ -9 +9,2 @@", "N3", "N4"])
  })
  it("falls back to a line's text where the highlighter has nothing for it", () => {
    expect(mergeDiffSides(file.lines, [], ["N0"])).toEqual(["@@ -1,3 +1,3 @@", "N0", "two`", "2`", "export { a }", "@@ -9 +9,2 @@", "x", "y"])
  })
})
