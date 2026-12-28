import { describe, it, expect, vi } from "vitest"
import { MethodNotFoundError, PermissionDeniedError, type Mesh } from "meshcall/web"
import { ControlPlaneClient } from "@/lib/mesh/control-client"
import vectors from "../../contracts/aa-chat-v1/reducer-vectors.json"
import type { AapSnapshot } from "@/lib/aap/web-client"
import type { ChatEvent, Delivery, RoomSnapshotPayload, RoomWatchFrame } from "@/lib/generated/chat"
import {
  artifactFilename,
  artifactTarget,
  collectArtifacts,
  loadArtifacts,
  readArtifact,
  readArtifactFile,
} from "@/lib/groups/artifacts"
import { ChatPlaneClient, subscribe } from "@/lib/groups/client"
import { groupError, MembershipDraft } from "@/lib/groups/membership"
import { interactionTarget, type JoinChoice, type Member } from "@/lib/groups/model"
import { finalReply, loadInteraction, readReply } from "@/lib/groups/private"
import { mergeHistory, reduceRoomState, reduceRooms } from "@/lib/groups/reducer"
import { replyFor, toRoomView } from "@/lib/groups/view"
import { translate } from "@/lib/i18n"
import { appNavRouteToWebHref, parseAppNavLink } from "@/lib/nav-links"
import type { DeviceRecord } from "@/lib/types/v3"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"

const initial = vectors.vectors[3].initial_state as unknown as RoomSnapshotPayload
const start = () => reduceRoomState(null, { type: "snapshot", snapshot: initial })!
const view = () => toRoomView(start(), (key, vars) => translate("zh-CN", key, vars), "zh-CN", 0)
const device = {
  id: "dev_alice_mac",
  orches_cli_installed: true,
  mode_hint: "normal",
  presence: "online",
  name: "Studio",
} as DeviceRecord
const signal = new AbortController().signal
const snapshot = {
  session: { id: "claude:s1", status: "waiting_interaction" },
  epoch: "epoch",
  load: { state: "ready" },
  interactions: ["int_other", "int_shell_9"].map((id) => ({
    id,
    title: id,
    actions: [{ kind: "button", id: "yes", label: "Yes" }],
  })),
  turns: [],
  slots: [],
  queued: [],
} as unknown as AapSnapshot
const receipt = {
  id: "d",
  role: "primary",
  aap_epoch: "epoch",
  aap_turn_id: "turn",
  allowed_actions: ["preview", "forward"],
  completion: { result: "completed", publication: "unpublished" },
} as Delivery
const member: Member = {
  id: "p",
  display_name: "评审",
  kind: "agent",
  can_preview: true,
  can_forward: true,
  subject: { type: "aap_session", aap_session: { device_id: device.id, session_id: "claude:s1" } },
}

function mockClient(unary: (service: string, method: string, body: unknown) => Promise<unknown>) {
  return new ChatPlaneClient({
    serviceUnary: <Req, Res>(service: string, method: string, body: Req) =>
      unary(service, method, body) as Promise<Res>,
    serviceStream: vi.fn(),
  })
}
describe("room privacy and native AAP", () => {
  it("opens only the exact authorized interaction and rechecks after revocation", async () => {
    const room = view()
    const row = room.rows[0]
    if (row.kind !== "interaction") throw Error("expected interaction")
    const target = interactionTarget(row.id, row.interaction)!
    expect(target).toBeTruthy()
    const manager = {
      readSessionSnapshot: vi.fn().mockResolvedValue(snapshot),
      interactSession: vi.fn().mockResolvedValue({ resolved: true }),
    }
    const detail = await loadInteraction(() => room, manager, device, target, signal)
    expect(detail.request.request_id).toBe("int_shell_9")
    await expect(detail.onAnswer("int_other", "yes")).rejects.toThrow()
    expect(manager.interactSession).not.toHaveBeenCalled()
    await detail.onAnswer("int_shell_9", "yes", { message: "ok" })
    expect(manager.interactSession).toHaveBeenCalledWith(device, {
      session_id: "claude:s1",
      interaction_id: "int_shell_9",
      action_id: "yes",
      input: { message: "ok" },
    })
    row.interaction.can_open_interaction = false
    await expect(detail.onAnswer("int_shell_9", "yes")).rejects.toThrow()
    await expect(loadInteraction(() => room, manager, device, target, signal)).rejects.toThrow()
    expect(manager.readSessionSnapshot).toHaveBeenCalledTimes(1)
    expect(manager.interactSession).toHaveBeenCalledTimes(1)
  })

  it("does not resurrect a private locator from a stale page on revoke", () => {
    const revoked = reduceRoomState(start(), vectors.vectors[3].frames[0] as RoomWatchFrame)!
    const next = mergeHistory(revoked, { events: initial.events, has_more: false })
    expect(next.events[0].interaction?.interaction_id).toBeUndefined()
    expect(next.participants[0].subject.aap_session).toBeUndefined()
    expect(next.events[0].interaction?.can_open_interaction).toBe(false)
  })

  it("reads older replies only while the authorized epoch, session and cursor match", async () => {
    const recent = { ...snapshot, turns: [{ id: "new", seq: 6 }], has_more: true }
    const older = {
      epoch: "epoch",
      turns: [
        {
          id: "turn",
          seq: 5,
          status: "completed",
          items: [{ type: "message", parts: [{ type: "text", text: "earlier" }] }],
        },
      ],
    }
    const manager = {
      readSessionSnapshot: vi.fn().mockResolvedValue(recent),
      readSessionPage: vi
        .fn()
        .mockResolvedValueOnce(older)
        .mockResolvedValueOnce({ ...older, epoch: "different" })
        .mockResolvedValueOnce(recent)
        .mockResolvedValueOnce(older),
    }
    const read = (allowed = () => true) => readReply(manager, device, "claude:s1", receipt, allowed, signal)
    await expect(read()).resolves.toBe("earlier")
    expect(manager.readSessionPage).toHaveBeenCalledWith(device, "claude:s1", "epoch", 6, signal)
    await expect(read()).resolves.toBeNull()
    await expect(read()).resolves.toBeNull()
    await expect(
      read(vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false))
    ).rejects.toThrow(/permission/)
    expect(manager.readSessionPage).toHaveBeenCalledTimes(4)
  })
  it("requires an exact epoch and turn and never forwards tool output, thinking or other turns", () => {
    const native = {
      ...snapshot,
      turns: [
        {
          id: "turn",
          status: "completed",
          items: [
            { type: "thinking", text: "private" },
            { type: "message", parts: [{ type: "text", text: "final" }] },
            { type: "tool", title: "secret" },
          ],
        },
        {
          id: "next",
          status: "completed",
          items: [{ type: "message", parts: [{ type: "text", text: "other" }] }],
        },
      ],
    } as unknown as AapSnapshot
    expect(finalReply(native, receipt)).toBe("final")
    expect(finalReply({ ...native, epoch: "stale" }, receipt)).toBeNull()
    expect(finalReply(native, { ...receipt, aap_turn_id: "absent" })).toBeNull()
    expect(replyFor(receipt, member)?.can_forward).toBe(true)
    expect(replyFor({ ...receipt, allowed_actions: [] }, member)).toBeNull()
    expect(replyFor({ ...receipt, role: "leader_cc" }, member)).toBeNull()
    expect(replyFor({ ...receipt, reply_event_id: "posted" }, member)).toBeNull()
  })
})

describe("membership", () => {
  const choices: JoinChoice[] = [{ create: { agent: "codex", device_id: device.id, display_name: "前端" } }]
  it("rejects encrypted devices and sync PIN before creating anything", async () => {
    const rpc = vi.fn().mockResolvedValue({ allowed: false, reason: "aa.chat.v1.sync_pin_unsupported" })
    const createSession = vi.fn()
    const submit = (record: DeviceRecord) =>
      new MembershipDraft().submit(mockClient(rpc), { createSession }, [record], choices, "架构")
    await expect(submit({ ...device, mode_hint: "encrypted" })).rejects.toThrow(/device_e2ee/)
    await expect(submit({ ...device, is_lan: true })).rejects.toThrow(/cloud_only/)
    await expect(submit({ ...device, presence: "offline" })).rejects.toThrow(/device_offline/)
    for (const orches_cli_installed of [false, undefined]) {
      await expect(submit({ ...device, orches_cli_installed })).rejects.toThrow(/device_orches_cli_required/)
    }
    expect(groupError(Error("aa.chat.v1.device_orches_cli_required"))).toBe("group.cliRequired")
    expect(rpc).not.toHaveBeenCalled()
    await expect(submit(device)).rejects.toThrow(/sync_pin/)
    expect(createSession).not.toHaveBeenCalled()
    expect(
      groupError(
        Object.assign(Error("blocked"), { details: { reason: "aa.chat.v1.device_permission_required" } })
      )
    ).toBe("group.denied")
  })
  it("retries the exact binding without creating a second session", async () => {
    const unary = vi
      .fn()
      .mockResolvedValueOnce({ allowed: true })
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValueOnce({})
    const chat = mockClient(unary)
    const draft = new MembershipDraft()
    const manager: Pick<DeviceTunnelManager, "createSession"> = {
      createSession: vi.fn().mockResolvedValue({ id: "codex:1" }),
    }
    const submit = () => draft.submit(chat, manager, [device], choices, "", "rm_1")
    await expect(submit()).rejects.toThrow()
    await expect(submit()).resolves.toBe("rm_1")
    expect(manager.createSession).toHaveBeenCalledTimes(1)
    expect(unary.mock.calls[1]).toEqual(unary.mock.calls[2])
    expect(unary.mock.calls[1]).toEqual([
      "aa.chat.v1.Chat",
      "add_agent_participant",
      expect.objectContaining({ display_name: "前端", session_id: "codex:1" }),
    ])
  })
  it("keeps room links and invitations scoped to one valid segment", () => {
    for (const path of ["groups/rm_test", "groups/accept?token=abc_def"]) {
      expect(appNavRouteToWebHref(parseAppNavLink("aa://" + path)!)).toBe("/" + path)
    }
    expect(parseAppNavLink("aa://groups/%2e%2e")).toBeNull()
    expect(parseAppNavLink("aa://groups/rm_test/extra")).toBeNull()
    expect(reduceRooms([], { type: "snapshot", snapshot: {} })).toEqual([])
  })
})

describe("optional artifacts", () => {
  const file = {
    artifact_id: "ar_file",
    kind: "drive_file",
    filename: "review.md",
    size_bytes: 3,
    producer_display_name: "设计",
  }
  const pr = {
    artifact_id: "ar_pr",
    kind: "github_pr",
    number: 1446,
    repo: "anywhere-labs/Agents-Anywhere",
    title: "Review",
    state: "merged",
  }
  it("accepts message metadata or a part and suppresses duplicate legacy text", () => {
    expect(collectArtifacts({ message: { parts: [{ type: "text" }] } })).toEqual([])
    expect(collectArtifacts({ message: { parts: [{ type: "artifact", artifact: file }] } })[0]).toMatchObject(
      { title: "review.md", by: "设计" }
    )
    const state = start()
    const event = {
      id: "e",
      room_id: state.room.id,
      seq: 5,
      kind: "message",
      created_at: "2026-01-01",
      message: {
        artifact: pr,
        sender_participant_id: "pt_agent_shared",
        parts: [{ type: "text", text: { text: "Review" } }],
      },
    } as unknown as ChatEvent
    const view = toRoomView({ ...state, events: [event] }, (key) => key, "en", 0)
    expect(view.rows[0]).toMatchObject({ kind: "message", parts: [], files: [{ status: "merged" }] })
    expect(artifactTarget(view.artifacts[0])).toBe(
      "https://github.com/anywhere-labs/Agents-Anywhere/pull/1446"
    )
    expect(artifactTarget({ ...view.artifacts[0], url: "javascript:alert(1)" })).toBeNull()
    expect(artifactTarget({ ...view.artifacts[0], url: "https://a:b@github.com/" })).toBeNull()
    expect(artifactTarget({ ...view.artifacts[0], url: "http://github.com/org/repo/pull/4" })).toBeNull()
    expect(artifactTarget({ ...view.artifacts[0], url: "https://www.github.com/org/repo/pull/4" })).toBe(
      "https://www.github.com/org/repo/pull/4"
    )
    const archived = {
      ...event,
      message: { ...event.message, artifact: { ...pr, archived_at: "2026-02-01" } },
    } as unknown as ChatEvent
    const next = reduceRoomState({ ...state, events: [archived] }, { type: "event_upsert", event })!
    expect(collectArtifacts(next.events[0])[0].archived).toBe(true)
    const window = { ...state, has_more_before: true, events: [{ ...event, seq: 151, id: "recent" }] }
    const updated = reduceRoomState(window, { type: "event_upsert", event: archived })!
    expect(updated.events.map((row) => row.seq)).toEqual([151])
    expect(mergeHistory(updated, { events: [archived] }).events.map((row) => row.seq)).toEqual([5, 151])
  })
  it("treats missing scopes and methods as optional without reconnecting all account watches", async () => {
    const close = vi.fn()
    const issueToken = vi
      .fn()
      .mockResolvedValue({ tokens: [{ router_url: "wss://router.example.test", token: "local" }] })
    const unary = vi
      .fn()
      .mockRejectedValueOnce(new PermissionDeniedError("scope missing"))
      .mockRejectedValueOnce(new MethodNotFoundError("not available"))
      .mockRejectedValueOnce(Error("offline"))
    const control = new ControlPlaneClient(
      { serverUrl: "https://control.example.test", getAccessToken: async () => "test", clientId: "test" },
      { issueToken, createMesh: () => ({ connect: vi.fn(), close, unary }) as unknown as Mesh }
    )
    const read = () => loadArtifacts(new ChatPlaneClient(control), "rm_1", signal)
    await expect(read()).resolves.toBeUndefined()
    await expect(read()).resolves.toBeUndefined()
    await expect(read()).rejects.toThrow("offline")
    expect(issueToken).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
  })
  it("reads every page, respects per-page grants, and only downloads through group-scoped chunks", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        artifacts: [pr],
        next_cursor: "cursor",
        archivable_artifact_ids: [pr.artifact_id],
      })
      .mockResolvedValueOnce({ artifacts: [file] })
      .mockResolvedValueOnce({ offset: 0, size_bytes: 3, data_base64: "YWI=", next_offset: 2 })
      .mockResolvedValueOnce({ offset: 2, size_bytes: 3, data_base64: "Yw==" })
    const client = mockClient(rpc)
    const items = await loadArtifacts(client, "rm_1", signal)
    if (!items) throw Error("Expected an artifact page")
    expect(items.map((i) => i.canArchive)).toEqual([true, false])
    const blob = await readArtifactFile(client, "rm_1", items[1], signal)
    expect(await blob.text()).toBe("abc")
    expect(rpc.mock.calls[3]).toEqual([
      "aa.chat.v1.Chat",
      "read_artifact_chunk",
      { offset: 2, limit: 524288, room_id: "rm_1", artifact_id: file.artifact_id },
    ])
    const corrupt = vi.fn().mockResolvedValueOnce({ offset: 0, size_bytes: 3, data_base64: "YWI=" })
    await expect(readArtifactFile(mockClient(corrupt), "rm_1", readArtifact(file)!, signal)).rejects.toThrow()
  })
})

describe("private notices", () => {
  const notice = (seq: number, target = "", actor = ""): ChatEvent => ({
    kind: "notice",
    id: String(seq),
    seq,
    room_id: "rm_1",
    epoch: 1,
    created_at: "2026-12-28",
    notice: {
      notice_type: "private_chat",
      actor_user_id: actor,
      actor_display_name: actor || "有人",
      target_participant_id: target,
      target_handle: "",
      target_display_name: target,
    },
  })
  function label(locale: "en" | "zh-CN", ...events: ChatEvent[]) {
    const room = toRoomView({ ...start(), events }, (k, vars) => translate(locale, k, vars), locale, 0)
    const row = room.rows[0]
    if (row.kind !== "notice") throw Error("missing notice")
    return row.label
  }
  it("localizes redacted actors and omits blank recipients even after merging", () => {
    expect(label("en", notice(1))).toBe("Someone sent 1 private message")
    expect(label("en", notice(1), notice(2, " "))).toBe("Someone sent 2 private messages")
    expect(label("zh-CN", notice(1))).toBe("有人发送了 1 条私聊消息")
    expect(label("zh-CN", notice(1), notice(2))).toBe("有人发送了 2 条私聊消息")
    expect(label("en", notice(1, "Review", "Kai"))).toBe("Kai sent 1 private message to Review")
    expect(label("en", notice(1, "Review", "Kai"), notice(2, "", "Kai"))).toBe(
      "Kai sent 2 private messages to Review"
    )
  })
})

describe("room watch recovery", () => {
  it.each(["router", "server", "persistent"])("handles %s denial after a snapshot", async (source) => {
    vi.useFakeTimers()
    const issueToken = vi.fn().mockResolvedValue({ tokens: [{ router_url: "wss://router.test", token: "test" }] })
    let calls = 0
    const control = new ControlPlaneClient(
      { serverUrl: "https://control.test", getAccessToken: async () => "test", clientId: "test" },
      {
        issueToken,
        createMesh: () => ({
          connect: async () => {},
          close: async () => {},
          async *serverStream() {
            const n = ++calls
            if (n === 1) yield { type: "snapshot" }
            if (n <= 2 || source === "persistent")
              throw new PermissionDeniedError("denied", {
                details: { source: source === "server" ? "server" : "router" },
              })
            yield { type: "snapshot" }
            throw new PermissionDeniedError("revoked", { details: { source: "server" } })
          },
        }) as unknown as Mesh,
      }
    )
    const apply = vi.fn()
    const reset = vi.fn()
    const chat = new ChatPlaneClient(control)
    const close = subscribe((s) => chat.watch("watch_rooms", {}, s), apply, reset)
    try {
      await vi.advanceTimersByTimeAsync(999)
      expect(calls).toBe(1)
      expect(reset).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(calls).toBe(source === "server" ? 1 : 3)
      expect(issueToken).toHaveBeenCalledTimes(source === "server" ? 1 : 2)
      expect(apply).toHaveBeenCalledTimes(source === "router" ? 2 : 1)
      expect(reset).toHaveBeenCalledTimes(source === "server" ? 1 : 2)
    } finally {
      close()
      await control.close()
      vi.useRealTimers()
    }
  })
})

it("bounds artifact downloads before decoding, including missing and inconsistent metadata", async () => {
  const file = readArtifact({ id: "ar_1", kind: "drive_file", filename: 'bad\\/:*?"<>|\u0000\u001ffile.txt' })!
  expect(artifactFilename(file)).toBe("bad_file.txt")
  const size_bytes = 128 * 1024 * 1024 + 1
  const rpc = vi.fn().mockResolvedValueOnce({ offset: 0, size_bytes, data_base64: "!" })
  const client = mockClient(rpc)
  const tooLarge = /artifact_file_too_large/
  await expect(readArtifactFile(client, "rm", { ...file, size_bytes }, signal)).rejects.toThrow(tooLarge)
  expect(rpc).not.toHaveBeenCalled()
  await expect(readArtifactFile(client, "rm", file, signal)).rejects.toThrow(tooLarge)
  rpc.mockResolvedValueOnce({ offset: 0, size_bytes: 1, data_base64: "YWJj" })
  await expect(readArtifactFile(client, "rm", file, signal)).rejects.toThrow("Oversized")
})
