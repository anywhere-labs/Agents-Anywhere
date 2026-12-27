import type { Message, PendingRequest } from "@/lib/types/v3"

// Only viewer-safe fields are allowed in this projection. Private reads go through
// the host callbacks below, never a field in the room timeline or its cache.
export interface Member {
  id: string
  display_name: string
  kind: "agent" | "human"
  agent?: string
  agent_label?: string
  is_leader?: boolean
  avatar?: string
  activity?: { label: string; elapsed: string }
  can_preview?: boolean
  can_open_session?: boolean
  // Resolve project paths from the viewer's local session index only.
  subject?: {
    type: "aap_session" | "user" | "system"
    aap_session?: { device_id: string; session_id: string } | null
  }
}
export type Part =
  | { type: "text"; text: { text: string } }
  | { type: "mention"; mention: { participant_id: string; display_name?: string } }

export type RequestStatus = {
  role: "approval" | "question"
  status: "pending" | "expired" | "resolved" | "dismissed"
  version: number
  can_open_interaction?: boolean
  interaction_id?: string
  device_id?: string
  session_id?: string
}
export type InteractionTarget = {
  eventId: string
  version: number
  interaction_id: string
  device_id: string
  session_id: string
}
export function interactionTarget(eventId: string, ix: RequestStatus): InteractionTarget | null {
  const { status, can_open_interaction, version, interaction_id, device_id, session_id } = ix
  if (status !== "pending" || !can_open_interaction || !interaction_id || !device_id || !session_id)
    return null
  return { eventId, version, interaction_id, device_id, session_id }
}
export type Reply = { delivery_id: string; participant_id: string; can_forward: boolean }
export type TimelineRow = { id: string; created_at: string } & (
  | { kind: "message"; sender: string; parts: Part[]; delivered?: boolean; reply?: Reply }
  | { kind: "notice"; sender: string; targets: string[]; count: number }
  | { kind: "interaction"; sender: string; interaction: RequestStatus }
)
export type RoomSettings = {
  leader_participant_id?: string
  busy_delivery_policy: "queue" | "defer" | "interrupt"
  paused: boolean
}
export type RoomView = {
  id: string
  title: string
  members: Member[]
  self: string
  rows: TimelineRow[]
  orchestration: RoomSettings
}
export type SessionChoice = { id: string; title: string; agent: string; device: string; device_id?: string }
export type AgentDraft = { agent: string; device_id: string; cwd?: string; display_name: string }
export type JoinChoice = { session: SessionChoice } | { create: AgentDraft }
export type GroupDirectory = {
  devices: { id: string; name: string; cwd?: string; engines: { id: string; name: string }[] }[]
  sessions: SessionChoice[]
}
export type InteractionDetail = {
  request: PendingRequest
  messages: Message[]
  onAnswer: (requestId: string, optionId: string, input?: unknown) => Promise<void>
  onOpenSlot?: (slotId: string) => void
}
export interface GroupActions {
  send: (parts: Part[], source_delivery_id?: string) => Promise<void>
  // Resolve the exact event in its authorized 1:1 session. Never fall back to pending[0].
  interaction: (target: InteractionTarget, signal: AbortSignal) => Promise<InteractionDetail>
  reply: (deliveryId: string, signal: AbortSignal) => Promise<string>
  preview: (memberId: string, signal: AbortSignal) => Promise<string>
  openSession: (memberId: string) => void
  configure?: (settings: RoomSettings) => Promise<void>
  add?: (choices: JoinChoice[]) => Promise<void>
  invite?: (email: string) => Promise<string>
}
