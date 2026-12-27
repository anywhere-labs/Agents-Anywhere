/**
 * Stateless first-party AAP v0.1 (`aap.v1.Agents` + `aap.v1.Sessions`) RPC facade over
 * `TunnelRpcHost`, bridging session calls and watch streams into `web-v3` timeline state.
 *
 * Invariants:
 * - `stopSession` arms `markSessionInterrupted` BEFORE the RPC returns (and `sendMessage` clears
 *   it) so rapid `running -> idle` transitions never emit false completion notifications.
 * - History pagination validates `isCurrent()` and `slice.epoch === epoch` (ignoring
 *   `epoch_mismatch`) so stale responses never corrupt a switched or rewound session.
 * - Queued sends record `queueIdByClientMsgId` on `host.sessionBridges` for optimistic matching.
 *
 * Gotchas:
 * - Older connectors lacking slot RPCs must degrade cleanly via `isUnsupportedSlotsMethodError`;
 *   history page sizes stay clamped (`HISTORY_PAGE_MAX_TURNS = 10`, cap `25`).
 */

import { buildAapContentParts } from "@/lib/aap/parts"
import { trackFeatureUsed } from "@/lib/telemetry/client-telemetry"
import {
  createAapSessionBridgeState,
  inspectRewindAfterTurnId,
  mapAapSession,
  mapAapSessionSummary,
  mapAapTurnsToMessages,
  mapInspectContextToPrepared,
  mergeAapBridgeTimelineSlice,
  reduceAapWatchEventToUiEvents,
  turnSeqFromGlobalSeq,
} from "@/lib/aap/timeline-adapter"
import {
  AapClientError,
  connectAapWeb,
  type AapSession,
  type AgentDescriptor,
  type CommandDescriptor,
  type CommandInvocation,
  type ContentPart,
  type SelectionValue,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotSnapshot,
  type SlotSummary,
  type SlotsWatchEvent,
  type SlotWatchEvent,
} from "@/lib/aap/web-client"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { DeviceClient } from "@/lib/generated/device"
import { isUnsupportedSlotsMethodError } from "@/lib/mesh/tunnel/mappers"
import type {
  CreateSessionPayload,
  InteractSessionPayload,
  ListMessagesParams,
  PrepareSessionPayload,
  SendMessagePayload,
  SendMessageResult,
  TunnelDeviceNamedRef,
  TunnelDeviceRef,
  TunnelRpcHost,
} from "@/lib/mesh/tunnel/types"
import { clearSessionInterrupted, markSessionInterrupted } from "@/lib/notifications/dispatcher"
import type { Message, PreparedAgent, Session, SessionListPayload, WatchEvent } from "@/lib/types/v3"

const INITIAL_WATCH_MAX_TURNS = 12
const HISTORY_PAGE_MAX_TURNS = 10
const HISTORY_PAGE_MAX_TURNS_CAP = 25
const SLOT_WATCH_MAX_TURNS = 10

export async function listSessions(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  limit?: number
): Promise<SessionListPayload> {
  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    const devClient = new DeviceClient(mesh, device.id)
    const [sessionsRes, projectsRes] = await Promise.all([
      aap.getSessions({ ...(limit != null ? { limit } : {}), summary_only: true }),
      devClient.list_projects(false).catch(() => ({ projects: [] })),
    ])
    const sessions = sessionsRes.sessions.map((s) => mapAapSessionSummary(s, device.id))
    const projectCwds = new Set<string>()
    for (const p of projectsRes.projects) projectCwds.add(p.cwd)
    for (const s of sessions) if (s.cwd) projectCwds.add(s.cwd)
    return { sessions, projects: [...projectCwds] }
  })
}

export async function* watchDeviceSessions(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  signal?: AbortSignal
): AsyncGenerator<SessionsWatchEvent, void, void> {
  const stream = host.streamWithRefresh(
    device,
    (mesh) => connectAapWeb(mesh, { instance: device.id }).watchSessions({ summary_only: true }, { signal }),
    signal
  )
  for await (const ev of stream) {
    if (signal?.aborted) break
    yield ev
  }
}

export async function prepareSession(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  payload: PrepareSessionPayload
): Promise<PreparedAgent> {
  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    const hasDraftSelections =
      payload.draft_selections !== undefined && Object.keys(payload.draft_selections).length > 0
    const ctx = await aap.inspectContext(
      {
        agent: payload.agent,
        ...(payload.cwd ? { cwd: payload.cwd } : {}),
        ...(hasDraftSelections ? { draft_selections: payload.draft_selections } : {}),
      },
      { timeoutMs: 60_000 }
    )
    return mapInspectContextToPrepared(ctx, payload.cwd)
  })
}

export async function getAapAgents(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<AgentDescriptor[]> {
  return host.withRefresh(device, async (mesh) => {
    const res = await connectAapWeb(mesh, { instance: device.id }).getAgents()
    return res.agents
  })
}

// One-shot reads never attach a competing watch or overwrite the live session bridge.
export function readSessionSnapshot(host: TunnelRpcHost, device: TunnelDeviceRef, sessionId: string, signal: AbortSignal) {
  return host.withRefresh(device, mesh => connectAapWeb(mesh, { instance: device.id })
    .getSnapshot({ session_id: sessionId, max_turns: 25, include_commands: false }, { signal }))
}

// Read a single older page without merging it into the open conversation's bridge.
export function readSessionPage(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  epoch: string,
  before: number,
  signal: AbortSignal
) {
  return host.withRefresh(device, mesh => connectAapWeb(mesh, { instance: device.id }).getTimeline(
    { session_id: sessionId, epoch, before_turn_seq: before, max_turns: HISTORY_PAGE_MAX_TURNS },
    { signal }
  ))
}

export async function createSession(
  host: TunnelRpcHost,
  device: TunnelDeviceNamedRef,
  payload: CreateSessionPayload
): Promise<Session> {
  // Keep `client_request_id` fixed across any pre-dispatch or idempotent tunnel-refresh retry
  // so Connector deduplicates the creation instead of minting a second session.
  const clientRequestId = `req_${randomUuid()}`
  let initialSend:
    | {
        client_msg_id: string
        parts: ContentPart[]
        command?: CommandInvocation
        delivery?: "auto" | "steer" | "queue"
      }
    | undefined
  if (payload.initial_send) {
    const parts = buildAapContentParts(payload.initial_send)
    initialSend = {
      client_msg_id: payload.initial_send.client_msg_id,
      parts,
      ...(payload.initial_send.command ? { command: payload.initial_send.command } : {}),
      ...(payload.initial_send.delivery ? { delivery: payload.initial_send.delivery } : {}),
    }
  }
  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    const res = await aap.createSession({
      client_request_id: clientRequestId,
      agent: payload.agent,
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
      ...(payload.config && Object.keys(payload.config).length > 0 ? { selections: payload.config } : {}),
      ...(initialSend ? { initial_send: initialSend } : {}),
    })
    return mapAapSession(res.session, { id: device.id, name: device.name ?? device.id })
  })
}

export async function renameSession(
  host: TunnelRpcHost,
  device: TunnelDeviceNamedRef,
  id: string,
  title: string
): Promise<Session> {
  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    const res = await aap.renameSession(id, title)
    return mapAapSession(res.session, { id: device.id, name: device.name ?? device.id })
  })
}

export async function deleteSession(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
): Promise<{ ok: true }> {
  return host.withRefresh(
    device,
    (mesh) => connectAapWeb(mesh, { instance: device.id }).deleteSession(id),
    { retryAfterDispatch: "never" }
  )
}

export async function* watchSession(
  host: TunnelRpcHost,
  device: TunnelDeviceNamedRef,
  sessionId: string,
  options?: { signal?: AbortSignal; slot_kinds?: SlotKind[] }
): AsyncGenerator<WatchEvent, void, void> {
  const signal = options?.signal
  const slotKinds = options?.slot_kinds ?? ["timeline", "checklist"]
  const bridge = createAapSessionBridgeState()
  const key = host.bridgeKey(device.id, sessionId)
  host.sessionBridges.set(key, bridge)

  const deviceInfo = { id: device.id, name: device.name ?? device.id }
  const stream = host.streamWithRefresh(
    device,
    (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).watchSession(
        {
          session_id: sessionId,
          max_turns: INITIAL_WATCH_MAX_TURNS,
          include_commands: false,
          slot_kinds: slotKinds,
        },
        { signal }
      ),
    signal
  )

  try {
    for await (const aapEvent of stream) {
      if (signal?.aborted) break
      const uiEvents = reduceAapWatchEventToUiEvents(bridge, aapEvent, deviceInfo)
      for (const uiEv of uiEvents) {
        yield uiEv
      }
    }
  } finally {
    if (host.sessionBridges.get(key) === bridge) {
      host.sessionBridges.delete(key)
    }
  }
}

export async function listMessages(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  params: ListMessagesParams
): Promise<{ messages: Message[]; has_more: boolean } | undefined> {
  const key = host.bridgeKey(device.id, params.id)
  const bridge = host.sessionBridges.get(key)
  const snapshotVersion = bridge?.snapshotVersion
  const epoch = bridge?.view?.epoch
  const isCurrent = () => host.sessionBridges.get(key) === bridge && bridge?.snapshotVersion === snapshotVersion
  try {
    return await host.withRefresh(device, async (mesh) => {
      if (!isCurrent()) return
      const aap = connectAapWeb(mesh, { instance: device.id })
      const beforeTurnSeq =
        params.before_seq != null ? turnSeqFromGlobalSeq(params.before_seq) : undefined
      const slice = await aap.getTimeline({
        session_id: params.id,
        ...(epoch !== undefined ? { epoch } : {}),
        ...(beforeTurnSeq != null ? { before_turn_seq: beforeTurnSeq } : {}),
        max_turns: Math.max(1, Math.min(params.limit ?? HISTORY_PAGE_MAX_TURNS, HISTORY_PAGE_MAX_TURNS_CAP)),
      })
      if (!isCurrent() || (epoch !== undefined && slice.epoch !== epoch)) return
      const sessionMeta: AapSession =
        bridge?.view?.session ?? (await aap.getSession(params.id)).session
      if (!isCurrent()) return
      if (bridge && slice.turns.length > 0) {
        mergeAapBridgeTimelineSlice(bridge, slice)
      }
      const messages = mapAapTurnsToMessages(slice.turns, {
        session: sessionMeta,
        slots: bridge?.view?.slots ?? [],
      })
      return { messages, has_more: slice.has_more }
    })
  } catch (err) {
    if (!isCurrent() || (err instanceof AapClientError && err.code === "epoch_mismatch")) return
    throw err
  }
}

export async function sendMessage(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  payload: SendMessagePayload
): Promise<SendMessageResult> {
  clearSessionInterrupted(device.id, payload.id)
  if (payload.delivery === "steer") {
    trackFeatureUsed("steer")
  }
  if ((payload.file_refs?.length ?? 0) > 0) {
    trackFeatureUsed("mentions")
  }
  if ((payload.attachments?.length ?? 0) > 0) {
    trackFeatureUsed("attachments")
  }
  const parts = buildAapContentParts(payload)

  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    const res = await aap.send({
      session_id: payload.id,
      client_msg_id: payload.client_msg_id,
      parts,
      ...(payload.command ? { command: payload.command } : {}),
      ...(payload.delivery ? { delivery: payload.delivery } : {}),
    })
    if (res.outcome === "queued") {
      const bridge = host.sessionBridges.get(host.bridgeKey(device.id, payload.id))
      bridge?.queueIdByClientMsgId.set(payload.client_msg_id, res.queue_id)
      return { message_id: res.queue_id, session_id: payload.id, delivered: "queued" }
    }
    return {
      message_id: res.item_id,
      session_id: payload.id,
      delivered: res.outcome,
    }
  })
}

export async function runSessionCommand(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  commandId: string,
  args?: string
): Promise<{ notice?: string }> {
  return host.withRefresh(
    device,
    (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).runCommand({
        session_id: sessionId,
        command_id: commandId,
        ...(args ? { args } : {}),
      }),
    { retryAfterDispatch: "never" }
  )
}

export async function interactSession(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  payload: InteractSessionPayload
): Promise<{ resolved: boolean }> {
  return host.withRefresh(
    device,
    (mesh) => connectAapWeb(mesh, { instance: device.id }).interact(payload),
    { retryAfterDispatch: "never" }
  )
}

export async function stopSession(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
): Promise<{ ok: true }> {
  // Arm local suppression BEFORE the RPC returns so fast `running -> idle` events stay silent.
  markSessionInterrupted(device.id, id)
  return host.withRefresh(device, (mesh) =>
    connectAapWeb(mesh, { instance: device.id }).interrupt(id)
  )
}

export async function stopSlot(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  slotId: string
): Promise<{ ok: true }> {
  return host.withRefresh(device, (mesh) =>
    connectAapWeb(mesh, { instance: device.id }).interrupt(sessionId, slotId)
  )
}

export async function setSessionConfig(
  host: TunnelRpcHost,
  device: TunnelDeviceNamedRef,
  id: string,
  configId: string,
  value: SelectionValue
): Promise<Session> {
  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    const { selections } = await aap.setSelections(id, { [configId]: value })
    const bridge = host.sessionBridges.get(host.bridgeKey(device.id, id))
    if (bridge?.view?.session) {
      const nextSession: AapSession = { ...bridge.view.session, selections }
      bridge.view = { ...bridge.view, session: nextSession }
      return mapAapSession(nextSession, { id: device.id, name: device.name ?? device.id })
    }
    const { session } = await aap.getSession(id)
    return mapAapSession(session, { id: device.id, name: device.name ?? device.id })
  })
}

export async function rewindSession(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  messageId: string,
  content?: string,
  mode: "conversation" | "files" | "both" = "conversation"
): Promise<{ message_id?: string }> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const bridge = host.sessionBridges.get(host.bridgeKey(device.id, id))
      const resolution = inspectRewindAfterTurnId(bridge, messageId)
      let afterTurnId: string | null
      if (resolution.status === "resolved") {
        afterTurnId = resolution.afterTurnId
      } else if (resolution.status === "needs_older_boundary" && bridge?.view) {
        // Target is at index 0 of a truncated window (`has_more === true`): fetch the single turn immediately
        // before it so rewinding keeps earlier history instead of sending `after_turn_id: null` and wiping everything.
        const prevSlice = await aap.getTimeline({
          session_id: id,
          epoch: bridge.view.epoch,
          before_turn_seq: resolution.beforeTurnSeq,
          max_turns: 1,
        })
        afterTurnId = prevSlice.turns.at(-1)?.id ?? null
      } else {
        throw new Error("Cannot resolve rewind target in the loaded conversation timeline.")
      }
      await aap.rewindSession({ session_id: id, after_turn_id: afterTurnId, mode })
      trackFeatureUsed("rewind")
      if (content) {
        const sent = await aap.send({
          session_id: id,
          client_msg_id: `msg_${randomUuid()}`,
          parts: [{ type: "text", text: content }],
          delivery: "auto",
        })
        return { message_id: sent.outcome === "queued" ? sent.queue_id : sent.item_id }
      }
      return {}
    },
    { retryAfterDispatch: "never" }
  )
}

export async function forkSession(
  host: TunnelRpcHost,
  device: TunnelDeviceNamedRef,
  id: string,
  messageId: string,
  title?: string
): Promise<Session> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const bridge = host.sessionBridges.get(host.bridgeKey(device.id, id))
      const uptoTurnId = bridge?.turnIdByMessageId.get(messageId) ?? messageId
      const res = await aap.forkSession({
        session_id: id,
        upto_turn_id: uptoTurnId,
        ...(title ? { title } : {}),
      })
      trackFeatureUsed("fork")
      return mapAapSession(res.session, { id: device.id, name: device.name ?? device.id })
    },
    { retryAfterDispatch: "never" }
  )
}

export async function cancelQueued(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  clientMsgId: string
): Promise<{ ok: true }> {
  const bridge = host.sessionBridges.get(host.bridgeKey(device.id, id))
  const queueId = bridge?.queueIdByClientMsgId.get(clientMsgId) ?? clientMsgId
  return host.withRefresh(
    device,
    (mesh) => connectAapWeb(mesh, { instance: device.id }).cancelQueued(id, queueId),
    { retryAfterDispatch: "never" }
  )
}

export async function compactSession(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  instructions?: string
): Promise<{ message_id: string }> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      await aap.runCommand({
        session_id: id,
        command_id: "compact",
        ...(instructions ? { args: instructions } : {}),
      })
      return { message_id: `compact_${Date.now()}` }
    },
    { retryAfterDispatch: "never" }
  )
}

export async function runSessionAction(
  host: TunnelRpcHost,
  device: TunnelDeviceNamedRef,
  id: string,
  actionId: string,
  input?: string,
  options?: { timeoutMs?: number }
): Promise<{ session?: Session; created_session?: Session; deleted?: boolean; notice?: string }> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const res = await connectAapWeb(mesh, { instance: device.id }).runSessionAction(
        {
          session_id: id,
          action_id: actionId,
          ...(input !== undefined ? { input } : {}),
        },
        { timeoutMs: options?.timeoutMs ?? 60_000 }
      )
      const deviceMeta = { id: device.id, name: device.name ?? device.id }
      return {
        ...(res.session ? { session: mapAapSession(res.session, deviceMeta) } : {}),
        ...(res.created_session ? { created_session: mapAapSession(res.created_session, deviceMeta) } : {}),
        ...(res.deleted ? { deleted: true } : {}),
        ...(res.notice ? { notice: res.notice } : {}),
      }
    },
    { retryAfterDispatch: "never" }
  )
}

export async function reloadSession(
  host: TunnelRpcHost,
  device: TunnelDeviceNamedRef,
  id: string,
  options?: { silent?: boolean }
): Promise<{ session?: Session; notice?: string }> {
  return runSessionAction(
    host,
    device,
    id,
    "reload",
    options?.silent ? "poll" : undefined,
    { timeoutMs: options?.silent ? 15_000 : 60_000 }
  )
}

export async function steerQueued(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  clientMsgId: string
): Promise<{ delivered: "steered" }> {
  const bridge = host.sessionBridges.get(host.bridgeKey(device.id, id))
  const queueId = bridge?.queueIdByClientMsgId.get(clientMsgId) ?? clientMsgId
  await host.withRefresh(
    device,
    (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).promoteQueued({
        session_id: id,
        queue_id: queueId,
        mode: "steer",
      }),
    { retryAfterDispatch: "never" }
  )
  return { delivered: "steered" }
}

export async function getSessionCommands(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  signal?: AbortSignal
): Promise<CommandDescriptor[]> {
  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    try {
      const res = await aap.getCommands(sessionId, { signal })
      return res.commands
    } catch (err) {
      if (
        err instanceof AapClientError &&
        (err.meshCode === "method_not_found" || err.code === "unsupported_capability")
      ) {
        const { session } = await aap.getSession(sessionId, { signal })
        return session.commands ?? []
      }
      throw err
    }
  })
}

export async function getSessionSlots(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  kinds?: SlotKind[],
  signal?: AbortSignal
): Promise<SlotSummary[]> {
  return host.withRefresh(device, async (mesh) => {
    const aap = connectAapWeb(mesh, { instance: device.id })
    try {
      const res = await aap.getSlots(
        { session_id: sessionId, ...(kinds ? { kinds } : {}) },
        { signal }
      )
      return res.slots
    } catch (err) {
      if (isUnsupportedSlotsMethodError(err)) {
        return []
      }
      throw err
    }
  })
}

export async function* watchSessionSlots(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  kinds?: SlotKind[],
  signal?: AbortSignal
): AsyncGenerator<SlotsWatchEvent, void, void> {
  const stream = host.streamWithRefresh(
    device,
    (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).watchSlots(
        { session_id: sessionId, ...(kinds ? { kinds } : {}) },
        { signal }
      ),
    signal
  )
  try {
    for await (const ev of stream) {
      if (signal?.aborted) break
      yield ev
    }
  } catch (err) {
    if (isUnsupportedSlotsMethodError(err)) {
      // Older Connector or legacy DSH bridge without `watch_slots`: keep the generator open until
      // the caller aborts so panel overview does not treat EOF as a disconnect reconnect loop.
      if (signal && !signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      }
      return
    }
    throw err
  }
}

export function getSlot(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  slotId: string,
  maxTurns?: number
): Promise<SlotSnapshot> {
  return host.withRefresh(device, (mesh) =>
    connectAapWeb(mesh, { instance: device.id }).getSlot({
      session_id: sessionId,
      slot_id: slotId,
      max_turns: maxTurns ?? SLOT_WATCH_MAX_TURNS,
    })
  )
}

export async function* watchSlot(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  slotId: string,
  signal?: AbortSignal
): AsyncGenerator<SlotWatchEvent, void, void> {
  const stream = host.streamWithRefresh(
    device,
    (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).watchSlot(
        { session_id: sessionId, slot_id: slotId, max_turns: SLOT_WATCH_MAX_TURNS },
        { signal }
      ),
    signal
  )
  for await (const ev of stream) {
    if (signal?.aborted) break
    yield ev
  }
}
