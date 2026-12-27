/**
 * Strongly-typed Tagged Envelope TypeScript definitions for `aa.chat.v1.Chat`.
 *
 * Strictly mirrors `alpha/server-alpha/aa_control/core/chat_models.py` and
 * `alpha/server-alpha/generated/aa-chat-v1.meshcall.json` with zero `any` degradation.
 */

export const CHAT_SERVICE_NAME = "aa.chat.v1.Chat" as const

export const CHAT_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export const ERR_ROOM_NOT_FOUND = "aa.chat.v1.room_not_found" as const
export const ERR_PARTICIPANT_NOT_FOUND = "aa.chat.v1.participant_not_found" as const
export const ERR_DEVICE_E2EE_UNSUPPORTED = "aa.chat.v1.device_e2ee_unsupported" as const
export const ERR_SESSION_ALREADY_IN_ROOM = "aa.chat.v1.session_already_in_room" as const
export const ERR_DEVICE_PERMISSION_REQUIRED = "aa.chat.v1.device_permission_required" as const
export const ERR_DEVICE_OFFLINE = "aa.chat.v1.device_offline" as const
export const ERR_INTERRUPT_HUMAN_ONLY = "aa.chat.v1.interrupt_human_only" as const
export const ERR_INTERACTION_NOT_INLINE = "aa.chat.v1.interaction_not_inline" as const
export const ERR_INTERACTION_CLOSED = "aa.chat.v1.interaction_closed" as const
export const ERR_INVITE_INVALID = "aa.chat.v1.invite_invalid" as const
export const ERR_HANDLE_TAKEN = "aa.chat.v1.handle_taken" as const
export const ERR_ROOM_PAUSED = "aa.chat.v1.room_paused" as const

export type RoomKind = "group" | "dm"
export type RoomEncryption = "none"
export type BusyDeliveryPolicy = "queue" | "defer" | "interrupt"
export type PauseReason = "manual" | "auto_hop_limit"

export type ParticipantKind = "human" | "agent" | "system"
export type ParticipantRole = "owner" | "member"
export type ParticipantActivity =
  | "idle"
  | "running"
  | "waiting"
  | "offline"
  | "paused_e2ee"
  | "error"
export type ParticipantSubjectType = "user" | "aap_session" | "system"

export type MessagePartType = "text" | "mention" | "resource_ref" | "attachment"
export type ResourceRefKind = "session" | "project" | "agent" | "device" | "file"
export type SenderKind = "human" | "agent"
export type NoticeType = "private_chat"
export type InteractionRole = "approval" | "question"
export type InteractionOptionStyle = "primary" | "default" | "danger"
export type InteractionStatus = "pending" | "resolved" | "expired" | "dismissed"
export type SystemEventType =
  | "room_created"
  | "participant_joined"
  | "participant_left"
  | "leader_changed"
  | "orchestration_paused"
  | "orchestration_resumed"
  | "auto_hop_limit_reached"
  | "member_paused_e2ee"
export type ChatEventKind = "message" | "notice" | "interaction" | "system"

export type DeliveryRole = "primary" | "leader_cc"
export type DeliveryStatus =
  | "pending"
  | "steered"
  | "delivered"
  | "queued"
  | "deferred"
  | "waiting_approval"
  | "replied"
  | "offline_queued"
  | "expired"
  | "paused_e2ee"
  | "cancelled"
  | "failed"

export type RoomWatchFrameType =
  | "snapshot"
  | "room_upsert"
  | "participant_upsert"
  | "participant_removed"
  | "event_upsert"
  | "delivery_upsert"
  | "cursor_upsert"
  | "viewer_capabilities_upsert"
  | "heartbeat"

export type RoomsWatchFrameType =
  | "snapshot"
  | "room_summary_upsert"
  | "room_removed"
  | "cursor_upsert"
  | "heartbeat"

// ---------------------------------------------------------------------------
// 3.1 Room & OrchestrationConfig
// ---------------------------------------------------------------------------

export interface OrchestrationConfig {
  leader_participant_id?: string | null
  busy_delivery_policy: BusyDeliveryPolicy
  paused: boolean
  pause_reason?: PauseReason | null
  max_auto_hops: number
  current_auto_hops: number
}

export interface Room {
  id: string
  kind: RoomKind
  title: string
  encryption: RoomEncryption
  owner_user_id: string
  has_external_humans: boolean
  epoch: number
  roster_version: number
  next_seq: number
  created_at: string
  updated_at: string
  archived_at?: string | null
  orchestration?: OrchestrationConfig | null
  ext?: Record<string, string> | null
}

// ---------------------------------------------------------------------------
// 3.2 Participant & ViewerRoomCapabilities
// ---------------------------------------------------------------------------

export interface HumanSubject {
  user_id: string
  email?: string | null
  avatar_url?: string | null
}

export interface AapSessionSubject {
  device_id: string
  device_name: string
  device_color?: string | null
  session_id: string
  agent_id: string
  agent_name: string
  cwd?: string | null
  owner_user_id: string
}

export interface ParticipantSubject {
  type: ParticipantSubjectType
  user?: HumanSubject | null
  aap_session?: AapSessionSubject | null
}

export interface Participant {
  id: string
  room_id: string
  kind: ParticipantKind
  handle: string
  display_name: string
  role: ParticipantRole
  subject: ParticipantSubject
  activity: ParticipantActivity
  activity_updated_at?: string | null
  joined_at: string
  removed_at?: string | null
}

export interface ViewerRoomCapabilities {
  room_id: string
  user_id: string
  can_manage_room: boolean
  can_toggle_pause: boolean
  accessible_device_ids: string[]
  removable_participant_ids: string[]
}

// ---------------------------------------------------------------------------
// 3.3 ChatEvent & MessagePart (Tagged Envelopes)
// ---------------------------------------------------------------------------

export interface TextPartPayload {
  text: string
}

export interface MentionPartPayload {
  participant_id: string
  handle: string
  display_name: string
  kind: ParticipantKind
}

export interface ResourceRefPartPayload {
  ref_kind: ResourceRefKind
  key: string
  label: string
  device_id: string
  device_name: string
  path?: string | null
  session_id?: string | null
  cwd?: string | null
}

export interface AttachmentPartPayload {
  name: string
  mime_type?: string | null
  size_bytes?: number | null
  drive_uri?: string | null
  path?: string | null
}

export interface MessagePart {
  type: MessagePartType
  text?: TextPartPayload | null
  mention?: MentionPartPayload | null
  resource_ref?: ResourceRefPartPayload | null
  attachment?: AttachmentPartPayload | null
}

export interface MessagePayload {
  sender_participant_id: string
  sender_kind: SenderKind
  parts: MessagePart[]
  preview_text: string
  reply_to_seq?: number | null
}

export interface NoticePayload {
  notice_type: NoticeType
  actor_user_id: string
  actor_display_name: string
  actor_participant_id?: string | null
  target_participant_id: string
  target_handle: string
  target_display_name: string
}

export interface InteractionButtonOption {
  id: string
  label: string
  style?: InteractionOptionStyle | null
}

export interface InteractionPayload {
  source_participant_id: string
  device_id: string
  session_id: string
  interaction_id: string
  role: InteractionRole
  blocking: boolean
  title: string
  summary?: string | null
  can_answer_inline: boolean
  options: InteractionButtonOption[]
  status: InteractionStatus
  resolved_by_user_id?: string | null
  resolved_by_display_name?: string | null
  resolved_option_label?: string | null
  resolved_at?: string | null
}

export interface SystemPayload {
  system_type: SystemEventType
  text: string
  meta?: Record<string, string> | null
}

export interface ChatEvent {
  id: string
  room_id: string
  epoch: number
  seq: number
  kind: ChatEventKind
  created_at: string
  client_msg_id?: string | null
  message?: MessagePayload | null
  notice?: NoticePayload | null
  interaction?: InteractionPayload | null
  system?: SystemPayload | null
}

// ---------------------------------------------------------------------------
// 3.4 Delivery & ReadCursor
// ---------------------------------------------------------------------------

export interface Delivery {
  id: string
  room_id: string
  event_id: string
  event_seq: number
  target_participant_id: string
  role: DeliveryRole
  requested_policy: BusyDeliveryPolicy
  status: DeliveryStatus
  error_code?: string | null
  error_message?: string | null
  updated_at: string
}

export interface ReadCursor {
  room_id: string
  user_id: string
  last_read_seq: number
  updated_at: string
}

// ---------------------------------------------------------------------------
// 4.x RPC Input / Output & Stream Frame Models
// ---------------------------------------------------------------------------

export interface AgentSessionRef {
  device_id: string
  session_id: string
  handle?: string | null
  display_name?: string | null
}

export interface RoomSummary {
  room: Room
  unread_count: number
  last_event_seq: number
  last_event_preview?: string | null
  last_event_at?: string | null
  participant_count: number
  active_agent_count: number
  pending_interaction_count: number
  read_cursor: ReadCursor
}

export interface ListRoomsResponse {
  rooms: RoomSummary[]
}

export interface RoomDetailResponse {
  room: Room
  participants: Participant[]
  read_cursor: ReadCursor
  viewer_capabilities: ViewerRoomCapabilities
}

export interface RoomResponse {
  room: Room
}

export interface ListEventsResponse {
  events: ChatEvent[]
  deliveries: Delivery[]
  has_more: boolean
}

export interface ParticipantResponse {
  participant: Participant
  room: Room
}

export interface SendMessageResponse {
  event: ChatEvent
  deliveries: Delivery[]
  deduplicated: boolean
}

export interface DeliveryResponse {
  delivery: Delivery
}

export interface EventResponse {
  event: ChatEvent
}

export interface ReadCursorResponse {
  read_cursor: ReadCursor
}

export interface RoomInviteView {
  invite_id: string
  room_id: string
  invitee_email?: string | null
  expires_at: string
  created_at: string
  accepted_at?: string | null
  revoked_at?: string | null
}

export interface CreateRoomInviteResponse {
  invite: RoomInviteView
  token: string
  invite_url: string
}

export interface ListRoomInvitesResponse {
  invites: RoomInviteView[]
}

export interface RoomInvitePreviewResponse {
  invite_id: string
  room_id: string
  room_title: string
  owner_display_name: string
  participant_count: number
  encryption: RoomEncryption
  invitee_email?: string | null
  expires_at: string
  already_member: boolean
}

export interface ChatOkResponse {
  ok: boolean
}

export interface RoomSnapshotPayload {
  room: Room
  participants: Participant[]
  events: ChatEvent[]
  deliveries: Delivery[]
  read_cursor: ReadCursor
  viewer_capabilities: ViewerRoomCapabilities
  has_more_before: boolean
}

export interface RoomWatchFrame {
  type: RoomWatchFrameType
  snapshot?: RoomSnapshotPayload | null
  room?: Room | null
  participant?: Participant | null
  participant_id?: string | null
  event?: ChatEvent | null
  delivery?: Delivery | null
  read_cursor?: ReadCursor | null
  viewer_capabilities?: ViewerRoomCapabilities | null
  server_time?: string | null
}

export interface RoomsSnapshotPayload {
  rooms: RoomSummary[]
}

export interface RoomsWatchFrame {
  type: RoomsWatchFrameType
  snapshot?: RoomsSnapshotPayload | null
  room_summary?: RoomSummary | null
  room_id?: string | null
  read_cursor?: ReadCursor | null
  server_time?: string | null
}
