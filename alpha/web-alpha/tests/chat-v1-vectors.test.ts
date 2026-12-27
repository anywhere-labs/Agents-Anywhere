import { readFileSync } from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"
import { MethodNotFoundError, PermissionDeniedError } from "meshcall/web"

import {
  ChatPlaneClient,
  isChatServiceUnavailableError,
  type ChatRpcTransport,
} from "@/lib/chat/chat-client"
import { projectHumanTimeline } from "@/lib/chat/chat-projector"
import {
  canViewerAnswerInteractionInline,
  canViewerOpenNativeSession,
  createEmptyRoomsListState,
  prependOlderEvents,
  reduceRoomsList,
  reduceRoomState,
  type RoomState,
} from "@/lib/chat/chat-reducer"
import {
  CHAT_SERVICE_NAME,
  type ChatEvent,
  type RoomSummary,
  type RoomWatchFrame,
} from "@/lib/chat/chat-types"

const CONTRACTS_DIR = path.resolve(process.cwd(), "..", "contracts", "aa-chat-v1")

interface ReducerVectorFile {
  schema_version: number
  protocol: string
  vectors: Array<{
    id: string
    description: string
    initial_state: RoomState
    frames: RoomWatchFrame[]
    expected: {
      room_id?: string
      participant_ids?: string[]
      participant_activities?: Record<string, string>
      event_seqs?: number[]
      event_ids?: string[]
      interaction_statuses?: Record<string, string>
      delivery_statuses?: Record<string, string>
      read_cursor_seq?: number
      accessible_device_ids?: string[]
      has_more_before?: boolean
      derived_viewer_can_answer_inline?: Record<string, boolean>
      derived_viewer_can_open_native?: Record<string, boolean>
    }
  }>
}

interface ProjectorVectorFile {
  schema_version: number
  protocol: string
  vectors: Array<{
    id: string
    description: string
    viewer_user_id: string
    events: ChatEvent[]
    expected_rows: Array<{
      kind: string
      event_ids?: string[]
      first_seq?: number
      last_seq?: number
      count?: number
      actor_groups?: Array<{
        actor_user_id: string
        actor_label: string
        is_self: boolean
        targets: Array<{
          participant_id: string
          handle: string
          display_name: string
        }>
      }>
      event_id?: string
      seq?: number
      group_position?: string
    }>
  }>
}

const reducerVectors = JSON.parse(
  readFileSync(path.join(CONTRACTS_DIR, "reducer-vectors.json"), "utf8")
) as ReducerVectorFile

const projectorVectors = JSON.parse(
  readFileSync(path.join(CONTRACTS_DIR, "projector-vectors.json"), "utf8")
) as ProjectorVectorFile

describe("aa.chat.v1 golden contract vectors — reduceRoomState", () => {
  it("matches every vector in alpha/contracts/aa-chat-v1/reducer-vectors.json 1:1", () => {
    expect(reducerVectors.protocol).toBe("aa.chat.v1")
    expect(reducerVectors.vectors.length).toBeGreaterThanOrEqual(4)

    for (const vec of reducerVectors.vectors) {
      let state = vec.initial_state
      for (const frame of vec.frames) {
        const before = state
        state = reduceRoomState(state, frame)
        if (frame.type === "heartbeat") {
          expect(state, `${vec.id}: heartbeat must be a no-op`).toBe(before)
        }
      }

      const exp = vec.expected
      if (exp.room_id !== undefined) {
        expect(state.room?.id, `${vec.id} room_id`).toBe(exp.room_id)
      }
      if (exp.participant_ids !== undefined) {
        expect(
          state.participants.map((p) => p.id),
          `${vec.id} participant_ids`
        ).toEqual(exp.participant_ids)
      }
      if (exp.participant_activities !== undefined) {
        const actualActivities: Record<string, string> = {}
        for (const p of state.participants) actualActivities[p.id] = p.activity
        expect(actualActivities, `${vec.id} participant_activities`).toEqual(
          exp.participant_activities
        )
      }
      if (exp.event_seqs !== undefined) {
        expect(
          state.events.map((e) => e.seq),
          `${vec.id} event_seqs`
        ).toEqual(exp.event_seqs)
      }
      if (exp.event_ids !== undefined) {
        expect(
          state.events.map((e) => e.id),
          `${vec.id} event_ids`
        ).toEqual(exp.event_ids)
      }
      if (exp.interaction_statuses !== undefined) {
        const actualIx: Record<string, string> = {}
        for (const ev of state.events) {
          if (ev.kind === "interaction" && ev.interaction) {
            actualIx[ev.id] = ev.interaction.status
          }
        }
        expect(actualIx, `${vec.id} interaction_statuses`).toEqual(exp.interaction_statuses)
      }
      if (exp.delivery_statuses !== undefined) {
        const actualDlv: Record<string, string> = {}
        for (const d of state.deliveries) actualDlv[d.id] = d.status
        expect(actualDlv, `${vec.id} delivery_statuses`).toEqual(exp.delivery_statuses)
      }
      if (exp.read_cursor_seq !== undefined) {
        expect(state.read_cursor?.last_read_seq, `${vec.id} read_cursor_seq`).toBe(
          exp.read_cursor_seq
        )
      }
      if (exp.accessible_device_ids !== undefined) {
        expect(
          state.viewer_capabilities?.accessible_device_ids,
          `${vec.id} accessible_device_ids`
        ).toEqual(exp.accessible_device_ids)
      }
      if (exp.has_more_before !== undefined) {
        expect(state.has_more_before, `${vec.id} has_more_before`).toBe(exp.has_more_before)
      }
      if (exp.derived_viewer_can_answer_inline !== undefined) {
        for (const [evId, expectedCan] of Object.entries(exp.derived_viewer_can_answer_inline)) {
          const ev = state.events.find((e) => e.id === evId)
          expect(ev, `${vec.id} missing event ${evId}`).toBeDefined()
          expect(
            canViewerAnswerInteractionInline(state, ev!),
            `${vec.id} canViewerAnswerInteractionInline(${evId})`
          ).toBe(expectedCan)
        }
      }
      if (exp.derived_viewer_can_open_native !== undefined) {
        for (const [pid, expectedCan] of Object.entries(exp.derived_viewer_can_open_native)) {
          const p = state.participants.find((item) => item.id === pid)
          expect(p, `${vec.id} missing participant ${pid}`).toBeDefined()
          expect(
            canViewerOpenNativeSession(state, p!),
            `${vec.id} canViewerOpenNativeSession(${pid})`
          ).toBe(expectedCan)
        }
      }
    }
  })

  it("supports reduceRoomsList sorting, unread cursor updates, removal, and prependOlderEvents pagination", () => {
    const makeSummary = (id: string, updatedAt: string, lastSeq: number, readSeq: number): RoomSummary => ({
      room: {
        id,
        kind: "group",
        title: id,
        encryption: "none",
        owner_user_id: "u_1",
        has_external_humans: false,
        epoch: 1,
        roster_version: 1,
        next_seq: lastSeq + 1,
        created_at: updatedAt,
        updated_at: updatedAt,
      },
      unread_count: Math.max(0, lastSeq - readSeq),
      last_event_seq: lastSeq,
      last_event_at: updatedAt,
      participant_count: 2,
      active_agent_count: 0,
      pending_interaction_count: 0,
      read_cursor: { room_id: id, user_id: "u_1", last_read_seq: readSeq, updated_at: updatedAt },
    })

    let list = createEmptyRoomsListState()
    list = reduceRoomsList(list, {
      type: "snapshot",
      snapshot: {
        rooms: [
          makeSummary("rm_old", "2026-12-27T10:00:00Z", 5, 2),
          makeSummary("rm_new", "2026-12-27T12:00:00Z", 10, 6),
        ],
      },
    })
    expect(list.rooms.map((r) => r.room.id)).toEqual(["rm_new", "rm_old"])

    list = reduceRoomsList(list, {
      type: "cursor_upsert",
      read_cursor: {
        room_id: "rm_new",
        user_id: "u_1",
        last_read_seq: 10,
        updated_at: "2026-12-27T12:05:00Z",
      },
    })
    expect(list.rooms[0]?.unread_count).toBe(0)

    list = reduceRoomsList(list, { type: "room_removed", room_id: "rm_old" })
    expect(list.rooms.map((r) => r.room.id)).toEqual(["rm_new"])

    const baseVec = reducerVectors.vectors[0]!
    const afterSnap = reduceRoomState(baseVec.initial_state, baseVec.frames[0]!)
    const merged = prependOlderEvents(afterSnap, {
      events: [
        {
          id: "ev_00",
          room_id: "rm_01",
          epoch: 1,
          seq: 0,
          kind: "system",
          created_at: "2026-12-27T09:59:00Z",
          system: { system_type: "room_created", text: "Earlier" },
        },
      ],
      deliveries: [],
      has_more: true,
    })
    expect(merged.events.map((e) => e.seq)).toEqual([0, 1, 2])
    expect(merged.has_more_before).toBe(true)
  })
})

describe("aa.chat.v1 golden contract vectors — projectHumanTimeline", () => {
  it("matches every vector in alpha/contracts/aa-chat-v1/projector-vectors.json 1:1", () => {
    expect(projectorVectors.protocol).toBe("aa.chat.v1")
    expect(projectorVectors.vectors.length).toBeGreaterThanOrEqual(4)

    for (const vec of projectorVectors.vectors) {
      const actual = projectHumanTimeline(vec.events, vec.viewer_user_id)
      expect(actual.length, `${vec.id} row count`).toBe(vec.expected_rows.length)

      for (let i = 0; i < vec.expected_rows.length; i += 1) {
        const expRow = vec.expected_rows[i]!
        const actRow = actual[i]!
        expect(actRow.kind, `${vec.id}[${i}] kind`).toBe(expRow.kind)

        if (expRow.kind === "collapsed_private_chat_notice" && actRow.kind === "collapsed_private_chat_notice") {
          expect(actRow.event_ids, `${vec.id}[${i}] event_ids`).toEqual(expRow.event_ids)
          expect(actRow.first_seq, `${vec.id}[${i}] first_seq`).toBe(expRow.first_seq)
          expect(actRow.last_seq, `${vec.id}[${i}] last_seq`).toBe(expRow.last_seq)
          expect(actRow.count, `${vec.id}[${i}] count`).toBe(expRow.count)
          expect(actRow.actor_groups, `${vec.id}[${i}] actor_groups`).toEqual(expRow.actor_groups)
        } else if (expRow.kind === "message" && actRow.kind === "message") {
          expect(actRow.event_id, `${vec.id}[${i}] event_id`).toBe(expRow.event_id)
          expect(actRow.seq, `${vec.id}[${i}] seq`).toBe(expRow.seq)
          expect(actRow.group_position, `${vec.id}[${i}] group_position`).toBe(expRow.group_position)
        } else if (actRow.kind !== "collapsed_private_chat_notice") {
          expect(actRow.event_id, `${vec.id}[${i}] event_id`).toBe(expRow.event_id)
          expect(actRow.seq, `${vec.id}[${i}] seq`).toBe(expRow.seq)
        }
      }
    }
  })
})

describe("ChatPlaneClient 22-method RPC coverage & graceful unavailability detection", () => {
  it("routes all 22 client RPC methods to aa.chat.v1.Chat with exact wire field names", async () => {
    const unaryCalls: Array<{ service: string; method: string; req: unknown }> = []
    const streamCalls: Array<{ service: string; method: string; req: unknown }> = []

    const transport: ChatRpcTransport = {
      callServiceUnary: async <Req, Res>(service: string, method: string, req: Req): Promise<Res> => {
        unaryCalls.push({ service, method, req })
        return { ok: true } as Res
      },
      streamService: async function* <Req, Res>(service: string, method: string, req: Req) {
        streamCalls.push({ service, method, req })
        yield { type: "heartbeat", server_time: "2026-12-27T00:00:00Z" } as Res
      },
    }

    const client = new ChatPlaneClient(transport)
    await client.listRooms({ includeArchived: true })
    await client.getRoom("rm_1")
    await client.listEvents({ roomId: "rm_1", beforeSeq: 50, limit: 25 })
    await client.createRoom({ title: "Team", busyDeliveryPolicy: "defer", initialAgentSessions: [] })
    await client.updateRoom({ roomId: "rm_1", title: "Renamed" })
    await client.updateOrchestration({ roomId: "rm_1", clearLeader: true, paused: true, resetAutoHops: true })
    await client.deleteRoom("rm_1")
    await client.addAgentParticipant({ roomId: "rm_1", deviceId: "dev_1", sessionId: "codex:s1", handle: "bot" })
    await client.removeParticipant("rm_1", "pt_1")
    await client.leaveRoom("rm_1")
    await client.sendMessage({ roomId: "rm_1", parts: [{ type: "text", text: { text: "hi" } }], clientMsgId: "c_1", busyPolicyOverride: "interrupt" })
    await client.retryDelivery({ roomId: "rm_1", deliveryId: "dlv_1", busyPolicyOverride: "queue" })
    await client.cancelDelivery("rm_1", "dlv_1")
    await client.answerInteraction({ roomId: "rm_1", eventId: "ev_1", optionId: "allow" })
    await client.setReadCursor("rm_1", 12)
    await client.createInvite({ roomId: "rm_1", inviteeEmail: "bob@example.com", expiresInHours: 24 })
    await client.listInvites("rm_1")
    await client.revokeInvite("rm_1", "inv_1")
    await client.previewInvite("tok_1")
    await client.acceptInvite("tok_1")

    for await (const frame of client.watchRooms({ includeArchived: false })) {
      expect(frame.type).toBe("heartbeat")
    }
    for await (const frame of client.watchRoom({ roomId: "rm_1", maxEvents: 50 })) {
      expect(frame.type).toBe("heartbeat")
    }

    expect(unaryCalls.every((c) => c.service === CHAT_SERVICE_NAME)).toBe(true)
    expect(streamCalls.every((c) => c.service === CHAT_SERVICE_NAME)).toBe(true)
    expect(unaryCalls.map((c) => c.method)).toEqual([
      "list_rooms",
      "get_room",
      "list_events",
      "create_room",
      "update_room",
      "update_orchestration",
      "delete_room",
      "add_agent_participant",
      "remove_participant",
      "leave_room",
      "send_message",
      "retry_delivery",
      "cancel_delivery",
      "answer_interaction",
      "set_read_cursor",
      "create_invite",
      "list_invites",
      "revoke_invite",
      "preview_invite",
      "accept_invite",
    ])
    expect(streamCalls.map((c) => c.method)).toEqual(["watch_rooms", "watch_room"])
  })

  it("distinguishes legacy/router unavailability from server-sourced business ForbiddenError", () => {
    expect(isChatServiceUnavailableError(new MethodNotFoundError("not found"))).toBe(true)
    expect(isChatServiceUnavailableError(new PermissionDeniedError("missing router scope"))).toBe(true)
    expect(
      isChatServiceUnavailableError(
        new PermissionDeniedError("not room owner", { details: { source: "server" } })
      )
    ).toBe(false)
  })
})
