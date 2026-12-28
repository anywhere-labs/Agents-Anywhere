// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ComponentProps, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import AcceptPage from "@/app/(workbench)/groups/accept/page"
import { ArtifactBubble, ArtifactTab } from "@/components/groups/group-artifacts"
import { GroupComposer } from "@/components/groups/group-composer"
import { useGroupPanel } from "@/components/groups/group-panel"
import { GroupThread } from "@/components/groups/group-thread"
import type { SidePanel } from "@/components/conversation/side-panel"
import type { SessionWorkspace } from "@/components/conversation/session-workspace"
import { CreateGroupDialog } from "@/components/groups/group-dialogs"
import { GroupSettings } from "@/components/groups/group-settings"
import { setLocale } from "@/components/i18n-provider"
import type { Artifact } from "@/lib/groups/artifacts"
import { readGroupInvite } from "@/lib/groups/invite"
import { groupDirectory } from "@/lib/groups/membership"
import type { GroupActions, RoomView } from "@/lib/groups/model"
import { translate, type MessageKey } from "@/lib/i18n"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"

const mocks = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn() },
  params: new URLSearchParams(),
  client: { call: vi.fn() },
  error: vi.fn(),
}))
vi.mock("next/navigation", () => ({
  useRouter: () => mocks.router,
  useSearchParams: () => mocks.params,
}))
vi.mock("sonner", () => ({ toast: { error: mocks.error } }))
vi.mock("@/components/groups/group-host", () => ({
  useGroups: () => ({ client: mocks.client }),
  groupHref: (id: string) => "/groups/" + id,
}))
vi.mock("@/lib/kernel", () => ({ useHostUi: () => ({ openExternalUrl: vi.fn() }) }))
vi.mock("@/components/conversation/session-workspace", () => ({
  SessionWorkspace: ({ sessionId, privateHint }: ComponentProps<typeof SessionWorkspace>) => (
    <button onClick={privateHint?.openSession}>{sessionId}</button>
  ),
}))
vi.mock("@/components/conversation/side-panel", () => ({
  SidePanel: ({ tabs, activeId, customTabs }: ComponentProps<typeof SidePanel>) =>
    tabs.map(({ id }) => <div key={id}>{customTabs?.render(id, activeId === id)}</div>),
}))
vi.mock("@/lib/workbench/device-info", () => ({ useDevice: () => ({ info: {} }) }))
vi.mock("@/components/groups/group-project-picker", () => ({
  useGroupProjects: () => ({}),
  useGroupProjectDialog: () => ({}),
  GroupProjectPicker: () => null,
}))
vi.mock("@/components/groups/group-details", () => ({
  GroupOverlay: ({ children }: { children: ReactNode }) => children,
}))

const t = (key: MessageKey) => translate("en", key)
const room: RoomView = {
  id: "rm_1", title: "Design", self: "p", members: [], artifacts: [], rows: [], hasEarlier: false,
  capabilities: { room_id: "rm_1", user_id: "u", can_manage_room: true, can_toggle_pause: true },
  orchestration: { busy_delivery_policy: "queue", paused: false },
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.client = { call: vi.fn() }
  setLocale("en")
})
afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
})

describe("group invitations", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/groups/accept?token=invite-secret&lang=en#join")
  })

  it("cleans the address and resumes after sign-in without exposing the token in next", async () => {
    mocks.client.call.mockRejectedValueOnce(Error("aa.chat.v1.invite_email_mismatch"))
    const view = render(<AcceptPage />)
    await screen.findByText(t("group.wrongEmail"))
    expect(window.location.search + window.location.hash).toBe("?lang=en#join")
    expect(JSON.stringify(window.history.state)).not.toContain("invite-secret")
    fireEvent.click(screen.getByRole("button", { name: t("shell.switchAccount") }))
    const url = new URL(mocks.router.push.mock.calls[0][0], window.location.href)
    expect(url.pathname).toBe("/sign-in")
    expect(url.searchParams.get("add")).toBe("1")
    const next = url.searchParams.get("next")!
    expect(next).toMatch(/^\/groups\/accept\?resume=/)
    expect(next).not.toContain("invite-secret")
    view.unmount()
    window.history.replaceState({}, "", next)
    mocks.client = { call: vi.fn().mockResolvedValue({ owner_display_name: "Kai", room_title: "Architecture" }) }
    render(<AcceptPage />)
    await screen.findByText("Architecture")
    expect(mocks.client.call).toHaveBeenCalledWith("preview_invite", { token: "invite-secret" })
    expect(window.location.search).toBe("")
    fireEvent.click(screen.getByRole("button", { name: t("group.cancel") }))
    expect(readGroupInvite()).toBeUndefined()
  })

  it("drops both stale errors and room details immediately on an in-place account change", async () => {
    mocks.client.call.mockRejectedValueOnce(Error("aa.chat.v1.invite_email_mismatch"))
    const view = render(<AcceptPage />)
    await screen.findByText(t("group.wrongEmail"))
    mocks.client = { call: vi.fn().mockResolvedValue({ owner_display_name: "Kai", room_title: "Architecture" }) }
    view.rerender(<AcceptPage />)
    expect(screen.queryByRole("alert")).toBeNull()
    await screen.findByText("Architecture")
    mocks.client = { call: vi.fn().mockRejectedValue(Error("aa.chat.v1.invite_invalid")) }
    view.rerender(<AcceptPage />)
    expect(screen.queryByText("Architecture")).toBeNull()
    await screen.findByText(t("group.badLink"))
  })

  it("ignores an old account's late join response after switching", async () => {
    const joined = Promise.withResolvers<{ room: { id: string } }>()
    mocks.client.call
      .mockResolvedValueOnce({ owner_display_name: "Kai", room_title: "Architecture" })
      .mockReturnValueOnce(joined.promise)
    const view = render(<AcceptPage />)
    fireEvent.click(await screen.findByRole("button", { name: t("group.join") }))
    mocks.client = { call: vi.fn().mockRejectedValue(Error("aa.chat.v1.invite_email_mismatch")) }
    view.rerender(<AcceptPage />)
    await screen.findByText(t("group.wrongEmail"))
    await act(async () => joined.resolve({ room: { id: "rm_old" } }))
    expect(mocks.router.replace).not.toHaveBeenCalled()
    expect(readGroupInvite()?.token).toBe("invite-secret")
  })

  it.each([
    ["aa.chat.v1.device_e2ee_unsupported", "group.e2ee"],
    ["cloud_only", "group.cloud"],
    [undefined, "group.pin"],
  ] as const)("explains denied eligibility for %s", async (reason, message) => {
    mocks.client.call.mockResolvedValue({ owner_display_name: "Kai", room_title: "Architecture", eligibility: { allowed: false, reason } })
    render(<AcceptPage />)
    await screen.findByText(t(message))
    expect(screen.getByRole("button", { name: t("group.join") }).hasAttribute("disabled")).toBe(true)
  })

  it("loads active invites on direct entry to sharing", async () => {
    const listInvites = vi.fn().mockResolvedValue([
      { invite_id: "i1", expires_at: "2100-01-12", invitee_email: "active@example.org" },
      { invite_id: "i2", expires_at: "2100-01-12", revoked_at: "2026-01-01", invitee_email: "old@example.org" },
    ])
    const actions = { invite: vi.fn(), listInvites } as unknown as GroupActions
    render(<GroupSettings invite room={room} actions={actions} />)
    await screen.findByText("active@example.org")
    expect(screen.queryByText("old@example.org")).toBeNull()
    expect(listInvites).toHaveBeenCalledTimes(1)
  })
})

describe("group artifacts", () => {
  const file: Artifact = {
    id: "a1", kind: "drive_file", title: "report.md", participant_id: "p", created_at: "2026-12-28",
  }
  it.each([
    ["aa.chat.v1.sync_pin_enabled", "group.pin"],
    ["aa.chat.v1.artifact_file_unavailable", "group.fileGone"],
    ["network error", "group.failed"],
  ] as const)("shows a distinct download error for %s", async (code, key) => {
    mocks.client.call.mockRejectedValueOnce(Error(code))
    render(<ArtifactTab room={{ ...room, artifacts: [file] }} retry={vi.fn()} />)
    fireEvent.click(screen.getByText(file.title))
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(t(key)))
  })

  it("filters links and disables archived files in the conversation", () => {
    const link: Artifact = { ...file, id: "a2", kind: "link", title: "Reference", url: "https://example.org" }
    const view = render(<ArtifactTab room={{ ...room, artifacts: [file, link] }} retry={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: t("group.linkFile") }))
    expect(screen.queryByText(file.title)).toBeNull()
    expect(screen.getByText(link.title)).toBeTruthy()
    const open = vi.fn()
    view.rerender(<ArtifactBubble item={{ ...file, archived: true }} open={open} />)
    const button = screen.getByRole("button")
    expect(button.hasAttribute("disabled")).toBe(true)
    fireEvent.click(button)
    expect(open).not.toHaveBeenCalled()
  })
})

it("offers only online cloud sessions not already bound to this room, keyed by device and session", () => {
  const device = (id: string): DeviceRecord => ({
    id, name: "Machine " + id, mode_hint: "normal", presence: "online", platform: "macos",
    connector_version: "3", created_at: "", last_seen_at: "", orches_cli_installed: true,
  })
  const devices: DeviceRecord[] = [
    device("first"), device("second"),
    { ...device("encrypted"), mode_hint: "encrypted" },
    { ...device("lan"), is_lan: true },
    { ...device("offline"), presence: "offline" },
    { ...device("owner"), orches_cli_installed: false },
    { ...device("shared"), ownership: "shared", orches_cli_installed: undefined },
  ]
  const session = (device_id: string): SessionSummary => ({
    device_id, title: "Session " + device_id, id: "same", agent: "codex", cwd: "/",
    state: "idle", pinned: false, unread: false, updated_at: "",
  })
  const directory = groupDirectory(devices, [
    ...devices.map((d) => session(d.id)), session("unknown"),
    { ...session("first"), title: "Another session", id: "other" },
    { ...session("second"), title: "Hidden", id: "hidden", hidden: true },
    { ...session("second"), title: "Archived", id: "archived", archived: true },
  ])
  expect(directory.devices.map((d) => d.id)).toEqual(["first", "second"])
  expect(directory.sessions.map((s) => s.title)).toEqual(["Session first", "Session second", "Another session"])
  render(
    <CreateGroupDialog
      directory={directory}
      close={vi.fn()}
      onSubmit={vi.fn()}
      addingTo={{
        title: "Architecture",
        members: [{
          id: "p1", kind: "agent", display_name: "Design",
          subject: { type: "aap_session", aap_session: { device_id: "first", session_id: "same" } },
        }],
      }}
    />
  )
  fireEvent.click(screen.getByText(t("group.existing")))
  expect(screen.queryByText("Session first")).toBeNull()
  expect(screen.getByText("Session second")).toBeTruthy()
  expect(screen.getByText("Another session")).toBeTruthy()
  expect(screen.getByText(t("group.offline"))).toBeTruthy()
  expect(screen.getByText(t("orches.askOwner"))).toBeTruthy()
  expect(screen.getByText(t("orches.missing"))).toBeTruthy()
  expect(screen.getAllByText(t("orches.installShort"))).toHaveLength(1)
  for (const id of ["owner", "offline", "shared"]) {
    expect(screen.getByText(new RegExp("Session " + id)).closest("button")?.disabled).toBe(true)
  }
})

it("explains a missing CLI in the roster even when the device record is unavailable", () => {
  const members: RoomView["members"] = [{ id: "a", display_name: "Reviewer", kind: "agent" }]
  const failure: RoomView["rows"][number] = {
    id: "e", kind: "message", created_at: "", sender: "p", parts: [], files: [], replies: [],
    author: { id: "p", kind: "human", display_name: "Alice" },
    receipts: [{
      id: "d", room_id: room.id, event_id: "e", event_seq: 1, target_participant_id: "a",
      role: "primary", requested_policy: "queue", status: "failed", updated_at: "",
      error_code: "aa.chat.v1.device_orches_cli_required",
    }],
  }
  function Roster({ rows }: Pick<RoomView, "rows">) {
    return useGroupPanel({ room: { ...room, members, rows }, actions: {} as GroupActions, mobile: false }).panel
  }
  const view = render(<Roster rows={[failure]} />)
  expect(screen.getByText(t("group.cliRequired"))).toBeTruthy()
  const next: typeof failure = {
    ...failure, id: "next", receipts: failure.receipts.map((r) => ({
      ...r, id: "retry", event_seq: 2, error_code: "device_offline", status: "deferred",
    })),
  }
  view.rerender(<Roster rows={[failure, next]} />)
  expect(screen.getByText(t("group.cliRequired"))).toBeTruthy()
  const queued: typeof failure = {
    ...next, receipts: next.receipts.map((r) => ({ ...r, error_code: undefined, status: "queued" })),
  }
  view.rerender(<Roster rows={[failure, queued]} />)
  expect(screen.getByText(t("group.cliRequired"))).toBeTruthy()
  const running: typeof failure = {
    ...queued, receipts: queued.receipts.map((r) => ({ ...r, execution_status: "running" })),
  }
  view.rerender(<Roster rows={[failure, running]} />)
  expect(screen.queryByText(t("group.cliRequired"))).toBeNull()
})

it("unmounts inactive member workspaces when switching tabs or closing the panel", () => {
  const members: RoomView["members"] = ["A", "B"].map((id) => ({
    id, kind: "agent", display_name: id, can_open_session: true,
    subject: { type: "aap_session", aap_session: { device_id: "dev", session_id: "workspace-" + id } },
  }))
  const openSession = vi.fn()
  function Harness() {
    const { panel, open, show } = useGroupPanel({
      room: { ...room, members }, actions: { openSession } as unknown as GroupActions, mobile: false,
    })
    return (
      <>
        <button onClick={() => open("A")}>First</button>
        <button onClick={() => open("B")}>Second</button>
        <button onClick={() => show(false)}>Close</button>
        {panel}
      </>
    )
  }
  render(<Harness />)
  fireEvent.click(screen.getByText("First"))
  expect(screen.getByText("workspace-A")).toBeTruthy()
  fireEvent.click(screen.getByText("Second"))
  expect(screen.queryByText("workspace-A")).toBeNull()
  fireEvent.click(screen.getByText("workspace-B"))
  expect(openSession).toHaveBeenCalledWith("B")
  fireEvent.click(screen.getByText("Close"))
  expect(screen.queryByText("workspace-B")).toBeNull()
})

it.each(["@REVIEW", "@评审"])("matches %s without displaying the internal handle", async (text) => {
  const members: RoomView["members"] = [
    { id: "a", kind: "agent", display_name: "评审", handle: "review" },
    { id: "b", kind: "agent", display_name: "前端", handle: "frontend" },
  ]
  render(<GroupComposer members={members} create={vi.fn()} send={vi.fn()} />)
  const editor = screen.getByRole("textbox")
  editor.textContent = text
  window.getSelection()?.collapse(editor.firstChild, text.length)
  fireEvent.input(editor)
  const option = await screen.findByRole("option", { name: "评审" })
  expect(option.textContent).not.toContain("review")
  expect(screen.getAllByRole("option")).toHaveLength(1)
})

it("still renders messages and delivery status when both timestamps are invalid", () => {
  const rows: RoomView["rows"] = [{
    id: "e", kind: "message", created_at: "invalid", sender: "a",
    author: { id: "a", kind: "agent", display_name: "Review" },
    parts: [{ type: "text", text: { text: "Hello" } }], files: [], replies: [],
    receipts: [{
      id: "d", room_id: room.id, event_id: "e", event_seq: 1, target_participant_id: "p",
      role: "primary", requested_policy: "queue", status: "deferred", updated_at: "", retry_after: "invalid",
    }],
  }]
  render(
    <GroupThread
      room={{ ...room, rows }}
      actions={{} as GroupActions}
      onArtifacts={vi.fn()}
      onInteraction={vi.fn()}
      onPreview={vi.fn()}
      onReply={vi.fn()}
    />
  )
  expect(screen.getByText("Hello")).toBeTruthy()
  expect(screen.getByRole("log").textContent).toContain(t("group.queued"))
  expect(screen.getByRole("log").querySelector("time")).toBeNull()
})
