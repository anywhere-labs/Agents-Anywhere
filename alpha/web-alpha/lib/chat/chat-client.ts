/**
 * Browser MeshCall client for `aa.chat.v1.Chat`.
 *
 * Shares the existing `ControlPlaneClient` Mesh WebSocket and its 1-shot `PermissionDeniedError`
 * Router Token refresh (rolling server upgrades), covering all 22 client RPC methods.
 */

import { MeshCallError, MethodNotFoundError, PermissionDeniedError } from "meshcall/web"

import {
  CHAT_SERVICE_NAME,
  type AgentSessionRef,
  type BusyDeliveryPolicy,
  type ChatOkResponse,
  type CreateRoomInviteResponse,
  type DeliveryResponse,
  type EventResponse,
  type ListEventsResponse,
  type ListRoomInvitesResponse,
  type ListRoomsResponse,
  type MessagePart,
  type ParticipantResponse,
  type ReadCursorResponse,
  type RoomDetailResponse,
  type RoomInvitePreviewResponse,
  type RoomKind,
  type RoomResponse,
  type RoomWatchFrame,
  type RoomsWatchFrame,
  type SendMessageResponse,
} from "./chat-types"

/** Minimal MeshCall transport satisfied by `ControlPlaneClient` (and simple test doubles). */
export interface ChatRpcTransport {
  callServiceUnary<Req, Res>(service: string, method: string, req: Req): Promise<Res>
  streamService<Req, Res>(
    service: string,
    method: string,
    req: Req,
    signal?: AbortSignal
  ): AsyncGenerator<Res, void, void>
}

/** True when an older control server has not deployed `aa.chat.v1.Chat` or router scopes omit it. */
export function isChatServiceUnavailableError(err: unknown): boolean {
  if (err instanceof MethodNotFoundError) return true
  if (err instanceof PermissionDeniedError) {
    const source =
      err.details && typeof err.details === "object" && !Array.isArray(err.details)
        ? (err.details as Record<string, unknown>).source
        : undefined
    return source !== "server"
  }
  if (err instanceof MeshCallError) {
    if (err.code === "method_not_found" || err.code === "unimplemented") return true
    if (err.code === "permission_denied" && err.source !== "server") return true
  }
  return false
}

/** Extract a namespaced `aa.chat.v1.*` or MeshCall error code from any thrown RPC error. */
export function extractChatErrorCode(err: unknown): string | null {
  if (err instanceof MeshCallError) {
    if (err.code.startsWith("aa.chat.v1.")) return err.code
    if (typeof err.reason === "string" && err.reason.startsWith("aa.chat.v1.")) return err.reason
    return err.code
  }
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code
  }
  return null
}

export class ChatPlaneClient {
  private readonly transport: ChatRpcTransport

  constructor(transport: ChatRpcTransport) {
    this.transport = transport
  }

  private call<Req, Res>(method: string, req: Req): Promise<Res> {
    return this.transport.callServiceUnary<Req, Res>(CHAT_SERVICE_NAME, method, req)
  }

  // ── 1. Room discovery & timeline queries ─────────────────────────────────

  async listRooms(params?: { includeArchived?: boolean }): Promise<ListRoomsResponse> {
    return this.call<{ include_archived?: boolean }, ListRoomsResponse>("list_rooms", {
      ...(params?.includeArchived !== undefined ? { include_archived: params.includeArchived } : {}),
    })
  }

  async getRoom(roomId: string): Promise<RoomDetailResponse> {
    return this.call<{ room_id: string }, RoomDetailResponse>("get_room", { room_id: roomId })
  }

  async listEvents(params: {
    roomId: string
    beforeSeq?: number | null
    limit?: number
  }): Promise<ListEventsResponse> {
    return this.call<
      { room_id: string; before_seq?: number | null; limit?: number },
      ListEventsResponse
    >("list_events", {
      room_id: params.roomId,
      ...(params.beforeSeq !== undefined && params.beforeSeq !== null
        ? { before_seq: params.beforeSeq }
        : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    })
  }

  // ── 2. Room lifecycle & orchestration mutations ──────────────────────────

  async createRoom(params: {
    title: string
    kind?: RoomKind
    busyDeliveryPolicy?: BusyDeliveryPolicy
    initialAgentSessions?: AgentSessionRef[]
  }): Promise<RoomDetailResponse> {
    return this.call<
      {
        title: string
        kind?: RoomKind
        busy_delivery_policy?: BusyDeliveryPolicy
        initial_agent_sessions?: AgentSessionRef[]
      },
      RoomDetailResponse
    >("create_room", {
      title: params.title,
      ...(params.kind ? { kind: params.kind } : {}),
      ...(params.busyDeliveryPolicy ? { busy_delivery_policy: params.busyDeliveryPolicy } : {}),
      ...(params.initialAgentSessions ? { initial_agent_sessions: params.initialAgentSessions } : {}),
    })
  }

  async updateRoom(params: {
    roomId: string
    title?: string | null
    archived?: boolean | null
  }): Promise<RoomResponse> {
    return this.call<
      { room_id: string; title?: string | null; archived?: boolean | null },
      RoomResponse
    >("update_room", {
      room_id: params.roomId,
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.archived !== undefined ? { archived: params.archived } : {}),
    })
  }

  async updateOrchestration(params: {
    roomId: string
    leaderParticipantId?: string | null
    clearLeader?: boolean
    busyDeliveryPolicy?: BusyDeliveryPolicy | null
    paused?: boolean | null
    maxAutoHops?: number | null
    resetAutoHops?: boolean
  }): Promise<RoomResponse> {
    return this.call<
      {
        room_id: string
        leader_participant_id?: string | null
        clear_leader?: boolean
        busy_delivery_policy?: BusyDeliveryPolicy | null
        paused?: boolean | null
        max_auto_hops?: number | null
        reset_auto_hops?: boolean
      },
      RoomResponse
    >("update_orchestration", {
      room_id: params.roomId,
      ...(params.leaderParticipantId !== undefined
        ? { leader_participant_id: params.leaderParticipantId }
        : {}),
      ...(params.clearLeader !== undefined ? { clear_leader: params.clearLeader } : {}),
      ...(params.busyDeliveryPolicy !== undefined
        ? { busy_delivery_policy: params.busyDeliveryPolicy }
        : {}),
      ...(params.paused !== undefined ? { paused: params.paused } : {}),
      ...(params.maxAutoHops !== undefined ? { max_auto_hops: params.maxAutoHops } : {}),
      ...(params.resetAutoHops !== undefined ? { reset_auto_hops: params.resetAutoHops } : {}),
    })
  }

  async deleteRoom(roomId: string): Promise<ChatOkResponse> {
    return this.call<{ room_id: string }, ChatOkResponse>("delete_room", { room_id: roomId })
  }

  // ── 3. Participant management ────────────────────────────────────────────

  async addAgentParticipant(params: {
    roomId: string
    deviceId: string
    sessionId: string
    handle?: string | null
    displayName?: string | null
  }): Promise<ParticipantResponse> {
    return this.call<
      {
        room_id: string
        device_id: string
        session_id: string
        handle?: string | null
        display_name?: string | null
      },
      ParticipantResponse
    >("add_agent_participant", {
      room_id: params.roomId,
      device_id: params.deviceId,
      session_id: params.sessionId,
      ...(params.handle !== undefined ? { handle: params.handle } : {}),
      ...(params.displayName !== undefined ? { display_name: params.displayName } : {}),
    })
  }

  async removeParticipant(roomId: string, participantId: string): Promise<ChatOkResponse> {
    return this.call<{ room_id: string; participant_id: string }, ChatOkResponse>(
      "remove_participant",
      { room_id: roomId, participant_id: participantId }
    )
  }

  async leaveRoom(roomId: string): Promise<ChatOkResponse> {
    return this.call<{ room_id: string }, ChatOkResponse>("leave_room", { room_id: roomId })
  }

  // ── 4. Messaging, deliveries, approvals & read cursor ────────────────────

  async sendMessage(params: {
    roomId: string
    parts: MessagePart[]
    clientMsgId: string
    busyPolicyOverride?: BusyDeliveryPolicy | null
    replyToSeq?: number | null
  }): Promise<SendMessageResponse> {
    return this.call<
      {
        room_id: string
        parts: MessagePart[]
        client_msg_id: string
        busy_policy_override?: BusyDeliveryPolicy | null
        reply_to_seq?: number | null
      },
      SendMessageResponse
    >("send_message", {
      room_id: params.roomId,
      parts: params.parts,
      client_msg_id: params.clientMsgId,
      ...(params.busyPolicyOverride !== undefined
        ? { busy_policy_override: params.busyPolicyOverride }
        : {}),
      ...(params.replyToSeq !== undefined ? { reply_to_seq: params.replyToSeq } : {}),
    })
  }

  async retryDelivery(params: {
    roomId: string
    deliveryId: string
    busyPolicyOverride?: BusyDeliveryPolicy | null
  }): Promise<DeliveryResponse> {
    return this.call<
      { room_id: string; delivery_id: string; busy_policy_override?: BusyDeliveryPolicy | null },
      DeliveryResponse
    >("retry_delivery", {
      room_id: params.roomId,
      delivery_id: params.deliveryId,
      ...(params.busyPolicyOverride !== undefined
        ? { busy_policy_override: params.busyPolicyOverride }
        : {}),
    })
  }

  async cancelDelivery(roomId: string, deliveryId: string): Promise<DeliveryResponse> {
    return this.call<{ room_id: string; delivery_id: string }, DeliveryResponse>("cancel_delivery", {
      room_id: roomId,
      delivery_id: deliveryId,
    })
  }

  async answerInteraction(params: {
    roomId: string
    eventId: string
    optionId: string
    reason?: string | null
  }): Promise<EventResponse> {
    return this.call<
      { room_id: string; event_id: string; option_id: string; reason?: string | null },
      EventResponse
    >("answer_interaction", {
      room_id: params.roomId,
      event_id: params.eventId,
      option_id: params.optionId,
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    })
  }

  async setReadCursor(roomId: string, lastReadSeq: number): Promise<ReadCursorResponse> {
    return this.call<{ room_id: string; last_read_seq: number }, ReadCursorResponse>(
      "set_read_cursor",
      { room_id: roomId, last_read_seq: lastReadSeq }
    )
  }

  // ── 5. Multi-human invitations (pure RPC, authenticated) ─────────────────

  async createInvite(params: {
    roomId: string
    inviteeEmail?: string | null
    expiresInHours?: number
  }): Promise<CreateRoomInviteResponse> {
    return this.call<
      { room_id: string; invitee_email?: string | null; expires_in_hours?: number },
      CreateRoomInviteResponse
    >("create_invite", {
      room_id: params.roomId,
      ...(params.inviteeEmail !== undefined ? { invitee_email: params.inviteeEmail } : {}),
      ...(params.expiresInHours !== undefined ? { expires_in_hours: params.expiresInHours } : {}),
    })
  }

  async listInvites(roomId: string): Promise<ListRoomInvitesResponse> {
    return this.call<{ room_id: string }, ListRoomInvitesResponse>("list_invites", {
      room_id: roomId,
    })
  }

  async revokeInvite(roomId: string, inviteId: string): Promise<ChatOkResponse> {
    return this.call<{ room_id: string; invite_id: string }, ChatOkResponse>("revoke_invite", {
      room_id: roomId,
      invite_id: inviteId,
    })
  }

  async previewInvite(token: string): Promise<RoomInvitePreviewResponse> {
    return this.call<{ token: string }, RoomInvitePreviewResponse>("preview_invite", { token })
  }

  async acceptInvite(token: string): Promise<RoomDetailResponse> {
    return this.call<{ token: string }, RoomDetailResponse>("accept_invite", { token })
  }

  // ── 6. Server streams (snapshot-first + idempotent upserts) ──────────────

  async *watchRooms(
    params?: { includeArchived?: boolean },
    signal?: AbortSignal
  ): AsyncGenerator<RoomsWatchFrame, void, void> {
    const req: { include_archived?: boolean } =
      params?.includeArchived !== undefined ? { include_archived: params.includeArchived } : {}
    yield* this.transport.streamService<typeof req, RoomsWatchFrame>(
      CHAT_SERVICE_NAME,
      "watch_rooms",
      req,
      signal
    )
  }

  async *watchRoom(
    params: { roomId: string; maxEvents?: number },
    signal?: AbortSignal
  ): AsyncGenerator<RoomWatchFrame, void, void> {
    const req: { room_id: string; max_events?: number } = {
      room_id: params.roomId,
      ...(params.maxEvents !== undefined ? { max_events: params.maxEvents } : {}),
    }
    yield* this.transport.streamService<typeof req, RoomWatchFrame>(
      CHAT_SERVICE_NAME,
      "watch_room",
      req,
      signal
    )
  }
}
