// Browser-safe AAP v0.1 MeshCall client & state reducers.
//
// `@anywhere-labs/aap`'s package exports expose only `.` (which includes Node stdio/ws/http transports)
// and `./meshcall` (which runtime-imports Node `meshcall`). Using `import type` from `@anywhere-labs/aap`
// gives full compile-time type safety against the vendored v0.1 schemas while keeping runtime bundles
// 100% browser-clean on `meshcall/web`.

import {
  CallCancelledError,
  ErrorCode,
  MeshCallError,
  UnauthenticatedError,
  type MeshCallRpc,
} from "meshcall/web"
import type {
  AgentDescriptor,
  AgentsWatchEvent,
  AuthenticateResult,
  AuthMethod,
  ChecklistEntry,
  CommandInvocation,
  ContentPart,
  CreateSessionRequest,
  CreateSessionResponse,
  FormField,
  ID,
  InspectContextRequest,
  InspectContextResponse,
  Interaction,
  InteractionAction,
  RunSessionActionResponse,
  Selection,
  SelectionValue,
  SendResult,
  Session,
  SessionCapabilities,
  SessionsWatchEvent,
  SlotKind,
  SlotSnapshot,
  SlotSummary,
  SlotsWatchEvent,
  SlotWatchEvent,
  Snapshot,
  TimelineItem,
  TimelineSlice,
  Turn,
  WatchEvent as AapWatchEvent,
} from "@anywhere-labs/aap"

export type CommandDescriptor = NonNullable<Session["commands"]>[number]

export type {
  AgentDescriptor,
  AgentsWatchEvent,
  AuthenticateResult,
  AuthMethod,
  ChecklistEntry,
  CommandInvocation,
  ContentPart,
  CreateSessionRequest,
  CreateSessionResponse,
  FormField,
  InspectContextRequest,
  InspectContextResponse,
  Interaction,
  InteractionAction,
  RunSessionActionResponse,
  Selection,
  SelectionValue,
  SendResult,
  Session as AapSession,
  SessionCapabilities,
  SessionsWatchEvent,
  SlotKind,
  SlotSnapshot,
  SlotSummary,
  SlotsWatchEvent,
  SlotWatchEvent,
  Snapshot as AapSnapshot,
  TimelineItem,
  TimelineSlice,
  Turn as AapTurn,
  AapWatchEvent,
}

export const AAP_MESHCALL_AGENTS_SERVICE = "aap.v1.Agents" as const
export const AAP_MESHCALL_SESSIONS_SERVICE = "aap.v1.Sessions" as const

export type AapErrorCode =
  | "invalid_argument"
  | "not_found"
  | "unauthenticated"
  | "unsupported_capability"
  | "epoch_mismatch"
  | "interaction_closed"
  | "busy"
  | "payload_too_large"
  | "cancelled"
  | "internal"

export class AapClientError extends Error {
  readonly code: AapErrorCode
  readonly retryable: boolean
  readonly details?: Record<string, unknown>
  readonly meshCode?: string

  constructor(
    code: AapErrorCode,
    message: string,
    opts?: { retryable?: boolean; details?: Record<string, unknown>; meshCode?: string; cause?: unknown }
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = "AapClientError"
    this.code = code
    this.retryable = opts?.retryable ?? false
    this.details = opts?.details
    this.meshCode = opts?.meshCode
  }
}

/**
 * True ONLY when the MeshCall Router itself refused the tunnel/router credential
 * (HTTP 401 / close 4401), never for application-level `agent_auth_required` or `client_revoked`.
 */
export function isRouterRefusal(err: unknown): boolean {
  if (!(err instanceof UnauthenticatedError)) return false
  const details = err.details as Record<string, unknown> | undefined
  return details?.source === "router"
}

function fromMeshCallError(err: unknown): AapClientError {
  if (err instanceof AapClientError) return err
  if (err instanceof CallCancelledError) {
    return new AapClientError("cancelled", err.message, {
      meshCode: ErrorCode.CANCELLED,
      cause: err,
    })
  }
  if (err instanceof MeshCallError) {
    const details = err.details as Record<string, unknown> | undefined
    const rest: Record<string, unknown> = {}
    if (details) {
      for (const [k, v] of Object.entries(details)) {
        if (k !== "aap_code") rest[k] = v
      }
    }
    if (err.reason && typeof rest.reason !== "string") {
      rest.reason = err.reason
    }
    const preserved = Object.keys(rest).length > 0 ? rest : undefined
    const aapCode = typeof details?.aap_code === "string" ? (details.aap_code as AapErrorCode) : null
    if (aapCode) {
      return new AapClientError(aapCode, err.message, {
        retryable: err.retryable,
        details: preserved,
        meshCode: err.code,
        cause: err,
      })
    }
    switch (err.code) {
      case ErrorCode.INVALID_ARGUMENT:
        return new AapClientError("invalid_argument", err.message, {
          details: preserved,
          meshCode: err.code,
          cause: err,
        })
      case ErrorCode.METHOD_NOT_FOUND:
        return new AapClientError("unsupported_capability", err.message, {
          details: preserved,
          meshCode: err.code,
          cause: err,
        })
      case ErrorCode.UNAUTHENTICATED:
        return new AapClientError("unauthenticated", err.message, {
          details: preserved,
          meshCode: err.code,
          cause: err,
        })
      case ErrorCode.CANCELLED:
        return new AapClientError("cancelled", err.message, {
          details: preserved,
          meshCode: err.code,
          cause: err,
        })
      case ErrorCode.RESOURCE_EXHAUSTED:
        return new AapClientError("payload_too_large", err.message, {
          retryable: err.retryable,
          details: preserved,
          meshCode: err.code,
          cause: err,
        })
      case ErrorCode.DEADLINE_EXCEEDED:
        return new AapClientError("internal", err.message, {
          retryable: true,
          details: preserved,
          meshCode: err.code,
          cause: err,
        })
      default:
        return new AapClientError("internal", err.message, {
          retryable: err.retryable,
          details: preserved,
          meshCode: err.code,
          cause: err,
        })
    }
  }
  return new AapClientError("internal", err instanceof Error ? err.message : String(err), { cause: err })
}

export interface AapCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export class AapWebClient {
  private readonly rpc: MeshCallRpc
  private readonly instance?: string

  constructor(rpc: MeshCallRpc, options?: { instance?: string }) {
    this.rpc = rpc
    this.instance = options?.instance
  }

  private async callUnary<TReq extends Record<string, unknown>, TRes>(
    service: string,
    method: string,
    params: TReq,
    options?: AapCallOptions & { idempotent?: boolean; idempotencyKey?: string }
  ): Promise<TRes> {
    try {
      return await this.rpc.unary<TReq, TRes>(service, method, params, {
        ...(this.instance !== undefined ? { instance: this.instance } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.idempotent ? { idempotent: true } : {}),
        ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      })
    } catch (err) {
      if (isRouterRefusal(err)) {
        throw err
      }
      throw fromMeshCallError(err)
    }
  }

  private stream<TReq extends Record<string, unknown>, TItem>(
    service: string,
    method: string,
    params: TReq,
    options?: AapCallOptions
  ): AsyncIterable<TItem> {
    const rpc = this.rpc
    const instance = this.instance
    return {
      async *[Symbol.asyncIterator]() {
        if (options?.signal?.aborted) return
        const rpcStream = rpc.serverStream<TReq, TItem>(service, method, params, {
          ...(instance !== undefined ? { instance } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        })
        const onAbort = () => {
          void rpcStream.cancel("caller_cancelled").catch(() => undefined)
        }
        options?.signal?.addEventListener("abort", onAbort, { once: true })
        try {
          for await (const item of rpcStream) {
            yield item
          }
        } catch (err) {
          if (options?.signal?.aborted || err instanceof CallCancelledError) {
            return
          }
          if (isRouterRefusal(err)) {
            throw err
          }
          throw fromMeshCallError(err)
        } finally {
          options?.signal?.removeEventListener("abort", onAbort)
          await rpcStream.cancel().catch(() => undefined)
        }
      },
    }
  }

  // ── aap.v1.Agents ──

  getAgents(options?: AapCallOptions): Promise<{ agents: AgentDescriptor[] }> {
    return this.callUnary(AAP_MESHCALL_AGENTS_SERVICE, "get_agents", {}, { ...options, idempotent: true })
  }

  watchAgents(options?: AapCallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.stream(AAP_MESHCALL_AGENTS_SERVICE, "watch_agents", {}, options)
  }

  authenticate(
    params: { agent?: string; method_id: string; input?: Record<string, string> },
    options?: AapCallOptions
  ): Promise<AuthenticateResult> {
    return this.callUnary(AAP_MESHCALL_AGENTS_SERVICE, "authenticate", params, options)
  }

  inspectContext(
    params: InspectContextRequest = {},
    options?: AapCallOptions
  ): Promise<InspectContextResponse> {
    return this.callUnary(AAP_MESHCALL_AGENTS_SERVICE, "inspect_context", params, {
      ...options,
      idempotent: true,
    })
  }

  // ── aap.v1.Sessions ──

  getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean } = {},
    options?: AapCallOptions
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", params, {
      ...options,
      idempotent: true,
    })
  }

  watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean } = {},
    options?: AapCallOptions
  ): AsyncIterable<SessionsWatchEvent> {
    return this.stream(AAP_MESHCALL_SESSIONS_SERVICE, "watch_sessions", params, options)
  }

  getSession(sessionId: ID, options?: AapCallOptions): Promise<{ session: Session }> {
    return this.callUnary(
      AAP_MESHCALL_SESSIONS_SERVICE,
      "get_session",
      { session_id: sessionId },
      { ...options, idempotent: true }
    )
  }

  createSession(
    params: CreateSessionRequest = {},
    options?: AapCallOptions
  ): Promise<CreateSessionResponse> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "create", params, {
      ...options,
      idempotencyKey: params.client_request_id,
    })
  }

  renameSession(
    sessionId: ID,
    title: string,
    options?: AapCallOptions
  ): Promise<{ session: Session }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "rename", { session_id: sessionId, title }, options)
  }

  deleteSession(sessionId: ID, options?: AapCallOptions): Promise<{ ok: true }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "delete", { session_id: sessionId }, options)
  }

  forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    options?: AapCallOptions
  ): Promise<{ session: Session }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "fork", params, options)
  }

  rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    options?: AapCallOptions
  ): Promise<{ epoch: string }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "rewind", params, options)
  }

  runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    options?: AapCallOptions
  ): Promise<RunSessionActionResponse> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "run_action", params, options)
  }

  getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    options?: AapCallOptions
  ): Promise<Snapshot> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "get_snapshot", params, {
      ...options,
      idempotent: true,
    })
  }

  getTimeline(
    params: {
      session_id: ID
      slot_id?: ID
      epoch?: string
      before_turn_seq?: number
      max_turns: number
    },
    options?: AapCallOptions
  ): Promise<TimelineSlice> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "get_timeline", params, {
      ...options,
      idempotent: true,
    })
  }

  watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    options?: AapCallOptions
  ): AsyncIterable<AapWatchEvent> {
    return this.stream(AAP_MESHCALL_SESSIONS_SERVICE, "watch", params, options)
  }

  send(
    params: {
      session_id: ID
      slot_id?: ID
      client_msg_id: string
      parts: ContentPart[]
      command?: CommandInvocation
      delivery?: "auto" | "steer" | "queue"
    },
    options?: AapCallOptions
  ): Promise<SendResult> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "send", params, {
      ...options,
      idempotencyKey: params.client_msg_id,
    })
  }

  cancelQueued(sessionId: ID, queueId: ID, options?: AapCallOptions): Promise<{ ok: true }> {
    return this.callUnary(
      AAP_MESHCALL_SESSIONS_SERVICE,
      "cancel_queued",
      { session_id: sessionId, queue_id: queueId },
      options
    )
  }

  promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    options?: AapCallOptions
  ): Promise<SendResult> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "promote_queued", params, options)
  }

  interrupt(sessionId: ID, slotId?: ID, options?: AapCallOptions): Promise<{ ok: true }> {
    return this.callUnary(
      AAP_MESHCALL_SESSIONS_SERVICE,
      "interrupt",
      slotId ? { session_id: sessionId, slot_id: slotId } : { session_id: sessionId },
      options
    )
  }

  setSelections(
    sessionId: ID,
    values: Record<string, SelectionValue>,
    options?: AapCallOptions
  ): Promise<{ selections: Selection[] }> {
    return this.callUnary(
      AAP_MESHCALL_SESSIONS_SERVICE,
      "set_selections",
      { session_id: sessionId, values },
      options
    )
  }

  runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    options?: AapCallOptions
  ): Promise<{ notice?: string }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "run_command", params, options)
  }

  interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    options?: AapCallOptions
  ): Promise<{ resolved: boolean }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "interact", params, options)
  }

  getCommands(
    sessionId: ID,
    options?: AapCallOptions
  ): Promise<{ commands: CommandDescriptor[] }> {
    return this.callUnary(
      AAP_MESHCALL_SESSIONS_SERVICE,
      "get_commands",
      { session_id: sessionId },
      { ...options, idempotent: true }
    )
  }

  getSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    options?: AapCallOptions
  ): Promise<{ slots: SlotSummary[] }> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "get_slots", params, {
      ...options,
      idempotent: true,
    })
  }

  watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    options?: AapCallOptions
  ): AsyncIterable<SlotsWatchEvent> {
    return this.stream(AAP_MESHCALL_SESSIONS_SERVICE, "watch_slots", params, options)
  }

  getSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    options?: AapCallOptions
  ): Promise<SlotSnapshot> {
    return this.callUnary(AAP_MESHCALL_SESSIONS_SERVICE, "get_slot", params, {
      ...options,
      idempotent: true,
    })
  }

  watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    options?: AapCallOptions
  ): AsyncIterable<SlotWatchEvent> {
    return this.stream(AAP_MESHCALL_SESSIONS_SERVICE, "watch_slot", params, options)
  }
}

export function connectAapWeb(rpc: MeshCallRpc, options?: { instance?: string }): AapWebClient {
  return new AapWebClient(rpc, options)
}

// ── Pure AAP State Reducers (mirroring `@anywhere-labs/aap` reducer.ts) ──

export interface ClientSessionView extends Snapshot {
  deleted: boolean
}

export function sortItems(items: readonly TimelineItem[]): TimelineItem[] {
  return [...items].sort((a, b) => a.seq - b.seq)
}

export function sortTurns(turns: readonly Turn[]): Turn[] {
  return [...turns]
    .map((turn) => ({ ...turn, items: sortItems(turn.items) }))
    .sort((a, b) => a.seq - b.seq)
}

export function upsertItemInList(items: readonly TimelineItem[], incoming: TimelineItem): TimelineItem[] {
  const map = new Map<string, TimelineItem>()
  for (const item of items) map.set(item.id, item)
  map.set(incoming.id, incoming)
  return sortItems([...map.values()])
}

export function upsertTurnInList(turns: readonly Turn[], incoming: Turn): Turn[] {
  const map = new Map<string, Turn>()
  for (const turn of turns) map.set(turn.id, turn)
  map.set(incoming.id, { ...incoming, items: sortItems(incoming.items) })
  return [...map.values()].sort((a, b) => a.seq - b.seq)
}

export function createClientSessionView(snapshot: Snapshot): ClientSessionView {
  return {
    ...snapshot,
    turns: sortTurns(snapshot.turns),
    deleted: false,
  }
}

export function applyAapWatchEvent(
  state: ClientSessionView | undefined,
  event: AapWatchEvent
): ClientSessionView | undefined {
  if (event.type === "snapshot") {
    return createClientSessionView(event.snapshot)
  }
  if (!state) return undefined
  switch (event.type) {
    case "session_upsert":
      return { ...state, session: event.session }
    case "session_deleted":
      return { ...state, deleted: true }
    case "load_upsert":
      return { ...state, load: event.load }
    case "turn_upsert":
      if (event.epoch !== state.epoch) return state
      return { ...state, turns: upsertTurnInList(state.turns, event.turn) }
    case "item_upsert": {
      if (event.epoch !== state.epoch) return state
      const idx = state.turns.findIndex((t) => t.id === event.turn_id)
      if (idx === -1) return state
      const target = state.turns[idx]
      const nextTurns = [...state.turns]
      nextTurns[idx] = { ...target, items: upsertItemInList(target.items, event.item) }
      return { ...state, turns: nextTurns }
    }
    case "queued_upsert":
      return { ...state, queued: event.queued }
    case "interactions_upsert":
      return { ...state, interactions: event.interactions }
    case "slot_summary_upsert": {
      const map = new Map(state.slots.map((s) => [s.id, s]))
      map.set(event.slot.id, event.slot)
      return { ...state, slots: [...map.values()] }
    }
    case "slot_deleted":
      return { ...state, slots: state.slots.filter((s) => s.id !== event.slot_id) }
  }
}

export function mergeTimelineSlice(state: ClientSessionView, slice: TimelineSlice): ClientSessionView {
  if (slice.epoch !== state.epoch) {
    throw new AapClientError(
      "epoch_mismatch",
      `Timeline slice epoch "${slice.epoch}" does not match view epoch "${state.epoch}"`
    )
  }
  const byId = new Map<string, Turn>()
  for (const turn of slice.turns) byId.set(turn.id, { ...turn, items: sortItems(turn.items) })
  for (const turn of state.turns) byId.set(turn.id, { ...turn, items: sortItems(turn.items) })
  return {
    ...state,
    turns: [...byId.values()].sort((a, b) => a.seq - b.seq),
    has_more: slice.has_more,
  }
}

export function applyAgentsWatchEvent(
  agents: readonly AgentDescriptor[],
  event: AgentsWatchEvent
): AgentDescriptor[] {
  if (event.type === "agents_snapshot") return [...event.agents]
  if (event.type === "agent_deleted") return agents.filter((a) => a.id !== event.agent_id)
  const map = new Map(agents.map((a) => [a.id, a]))
  map.set(event.agent.id, event.agent)
  return [...map.values()]
}

export function applySessionsWatchEvent(
  sessions: readonly Session[],
  event: SessionsWatchEvent
): Session[] {
  if (event.type === "sessions_snapshot") {
    return [...event.sessions].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  }
  if (event.type === "session_deleted") {
    return sessions.filter((s) => s.id !== event.session_id)
  }
  const map = new Map(sessions.map((s) => [s.id, s]))
  map.set(event.session.id, event.session)
  return [...map.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
}

export function applySlotsWatchEvent(
  slots: readonly SlotSummary[],
  event: SlotsWatchEvent
): SlotSummary[] {
  if (event.type === "slots_snapshot") {
    return [...event.slots]
  }
  if (event.type === "slot_deleted") {
    return slots.filter((s) => s.id !== event.slot_id)
  }
  const map = new Map(slots.map((s) => [s.id, s]))
  map.set(event.slot.id, event.slot)
  return [...map.values()]
}

export function applySlotWatchEvent(
  state: SlotSnapshot | null,
  event: SlotWatchEvent
): SlotSnapshot | null {
  switch (event.type) {
    case "slot_snapshot":
      return event.snapshot.kind === "timeline"
        ? { ...event.snapshot, turns: sortTurns(event.snapshot.turns) }
        : event.snapshot
    case "slot_summary_upsert":
      if (!state || event.slot.kind !== state.kind) return state
      return { ...state, slot: event.slot } as SlotSnapshot
    case "turn_upsert":
      if (!state || state.kind !== "timeline" || event.epoch !== state.epoch) return state
      return { ...state, turns: upsertTurnInList(state.turns, event.turn) }
    case "item_upsert": {
      if (!state || state.kind !== "timeline" || event.epoch !== state.epoch) return state
      const idx = state.turns.findIndex((t) => t.id === event.turn_id)
      if (idx === -1) return state
      const target = state.turns[idx]
      const nextTurns = [...state.turns]
      nextTurns[idx] = { ...target, items: upsertItemInList(target.items, event.item) }
      return { ...state, turns: nextTurns }
    }
    case "slot_deleted":
      return null
  }
}

export function resolveItemRenderKey(item: TimelineItem): string {
  if (item.type === "user" && item.client_msg_id) {
    return `cmsg:${item.client_msg_id}`
  }
  return `item:${item.id}`
}
