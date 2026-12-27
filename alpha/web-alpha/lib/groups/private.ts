import { mapAapSnapshotToControl, mapAapTurnsToMessages } from "@/lib/aap/timeline-adapter"
import type { AapSnapshot } from "@/lib/aap/web-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord } from "@/lib/types/v3"
import type { Delivery } from "@/lib/generated/chat"
import { interactionTarget, type InteractionDetail, type InteractionTarget, type RoomView } from "./model"

// A reply can predate the latest snapshot. Keep only one page in memory and
// stop on permission loss, an epoch change, or a cursor that no longer advances.
export async function readReply(
  manager: Pick<DeviceTunnelManager, "readSessionSnapshot" | "readSessionPage">,
  device: DeviceRecord,
  session: string,
  delivery: Delivery,
  allowed: () => boolean,
  signal: AbortSignal
) {
  const check = () => {
    signal.throwIfAborted()
    if (!allowed()) throw Error("aa.chat.v1.device_permission_required")
  }
  check()
  if (!delivery.aap_turn_id || !delivery.aap_epoch) return null
  const snapshot = await manager.readSessionSnapshot(device, session, signal)
  check()
  if (snapshot.session.id !== session) return null
  let page: Pick<AapSnapshot, "epoch" | "turns" | "has_more"> = snapshot
  let cursor = Infinity
  while (page.epoch === delivery.aap_epoch) {
    if (page.turns.some((turn) => turn.id === delivery.aap_turn_id)) return finalReply(page, delivery)
    const before = page.turns[0]?.seq
    if (!page.has_more || before == null || before >= cursor) break
    cursor = before
    page = await manager.readSessionPage(device, session, delivery.aap_epoch, before, signal)
    check()
  }
  return null
}

export function finalReply(snapshot: Pick<AapSnapshot, "epoch" | "turns">, d: Delivery) {
  if (
    !d.aap_epoch ||
    d.aap_epoch !== snapshot.epoch ||
    !d.aap_turn_id ||
    (d.completion?.turn_id && d.completion.turn_id !== d.aap_turn_id)
  )
    return null
  const turn = snapshot.turns.find((turn) => turn.id === d.aap_turn_id && turn.status === "completed")
  if (!turn) return null
  // Only the final assistant message, never reasoning, intermediate commentary, tools or attachments.
  const last = turn.items.findLast((item) => item.type === "message")
  if (last?.type !== "message") return null
  return (
    last.parts
      .flatMap((p) => (p.type === "text" ? [p.text] : p.type === "snippet" ? [p.text] : []))
      .join("")
      .trim() || null
  )
}

export function authorizedDevice(devices: DeviceRecord[], deviceId: string) {
  const device = devices.find((d) => d.id === deviceId)
  if (!device || device.is_lan || device.mode_hint !== "normal" || device.presence !== "online")
    throw Error("aa.chat.v1.device_permission_required")
  return device
}

export async function loadInteraction(
  getRoom: () => RoomView,
  manager: Pick<DeviceTunnelManager, "readSessionSnapshot" | "interactSession">,
  device: DeviceRecord,
  target: InteractionTarget,
  signal: AbortSignal
): Promise<InteractionDetail> {
  function check() {
    signal.throwIfAborted()
    const room = getRoom()
    const row = room.rows.find((r) => r.id === target.eventId)
    const current = row?.kind === "interaction" && interactionTarget(row.id, row.interaction)
    if (
      !current ||
      current.device_id !== device.id ||
      current.device_id !== target.device_id ||
      current.session_id !== target.session_id ||
      current.interaction_id !== target.interaction_id ||
      current.version !== target.version ||
      !room.capabilities.accessible_device_ids?.includes(device.id)
    )
      throw Error("aa.chat.v1.interaction_closed")
  }
  check()
  const snapshot = await manager.readSessionSnapshot(device, target.session_id, signal)
  check()
  if (snapshot.session.id !== target.session_id) throw Error("aa.chat.v1.interaction_closed")
  const request = mapAapSnapshotToControl(snapshot).control.pending.find(
    (p) => p.request_id === target.interaction_id
  )
  if (!request) throw Error("aa.chat.v1.interaction_closed")
  return {
    request,
    messages: mapAapTurnsToMessages(snapshot.turns, snapshot),
    onAnswer: async (id, action_id, input) => {
      check()
      if (id !== target.interaction_id) throw Error("aa.chat.v1.interaction_closed")
      const response = await manager.interactSession(device, {
        session_id: target.session_id,
        interaction_id: id,
        action_id,
        ...(input === undefined ? {} : { input }),
      })
      if (!response.resolved) throw Error("aa.chat.v1.interaction_closed")
    },
  }
}
