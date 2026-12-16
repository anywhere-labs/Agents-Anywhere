import type { SlotKind, SlotSummary, SlotsWatchEvent } from "@/lib/aap/web-client"
import { isUnsupportedSlotsMethodError } from "@/lib/mesh/device-tunnel"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { isTerminalStreamError } from "@/lib/platform/reconnect-policy"
import type { DeviceRecord } from "@/lib/types/v3"

import type { Member, Phase, Team } from "./model"

export const MAX_RADAR_SLOT_STREAMS = 4
export const MAX_RADAR_DEVICE_SLOT_STREAMS = 2

type SlotDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence" | "e2e_public_key_hint">
export type SlotTarget = { key: string; device: SlotDevice; sessionId: string; active?: boolean }
export type SlotClient = {
  watchSessionSlots(
    device: SlotDevice,
    sessionId: string,
    kinds: SlotKind[],
    signal: AbortSignal,
    options: { unsupported: "throw" }
  ): AsyncIterable<SlotsWatchEvent>
}
type Observation = { member: Member; updated: number }
type SlotSnapshot = ReadonlyMap<string, { target: SlotTarget; team: Team }>
export const EMPTY_RADAR_SLOTS: SlotSnapshot = new Map()

const RESET_BACKOFF_MS = 10_000
const MAX_SNAPSHOT_MISSES = 3
export const RADAR_FIRST_SNAPSHOT_MS = 15_000
export const RADAR_EMPTY_SUMMARY_GRACE_MS = 30_000
export const RADAR_OPEN_RETRY_COOLDOWN_MS = 60_000

function memberPhase(status: SlotSummary["status"]): Phase {
  switch (status) {
    case "running":
    case "completed":
    case "failed":
    case "cancelled":
      return status
    case "waiting_interaction":
      return "waiting"
    default:
      return "unknown"
  }
}

function observeMember(slot: SlotSummary): Observation | undefined {
  if (!slot || slot.kind !== "timeline" || slot.role !== "subagent" || typeof slot.id !== "string" || !slot.id) return
  const updated = Date.parse(slot.updated_at)
  const name = typeof slot.title === "string" ? slot.title.trim() : ""
  return {
    member: { id: slot.id, name: name === slot.id ? "" : name, phase: memberPhase(slot.status) },
    updated: Number.isFinite(updated) ? updated : 0,
  }
}

function upsertMember(members: Map<string, Observation>, highWater: Map<string, Observation>, slot: SlotSummary, fromSnapshot = false) {
  const observation = observeMember(slot)
  if (!observation) return
  const { id } = observation.member
  const previous = highWater.get(id)
  if (previous && previous.updated > observation.updated) {
    // Keep an older replay from resurrecting an absent member. For a fresh snapshot of a still-present
    // member, retaining its already-observed newer phase avoids replaying the same transition.
    if (fromSnapshot || members.has(id)) members.set(id, previous)
    return
  }
  highWater.delete(id)
  highWater.set(id, observation)
  if (highWater.size > 512) highWater.delete(highWater.keys().next().value!)
  members.set(id, observation)
}

export function sameSlotTarget(a: SlotTarget, b: SlotTarget): boolean {
  return a.key === b.key && a.sessionId === b.sessionId && a.device.id === b.device.id &&
    a.device.mode_hint === b.device.mode_hint && a.device.presence === b.device.presence &&
    a.device.e2e_public_key_hint === b.device.e2e_public_key_hint
}

type Stream = { target: SlotTarget; controller: AbortController; highWater: Map<string, Observation> }
type Deferred = { target: SlotTarget; reason: "empty" | "terminal" | "transient"; timer?: ReturnType<typeof setTimeout> }

/** One pool per account's native manager, never keyed by a bare device/session id globally. */
export class RadarSlotPool {
  private readonly demands = new Map<symbol, readonly SlotTarget[]>()
  private readonly streams = new Map<string, Stream>()
  /** Skip terminal errors until demand changes; transient opens yield their quota during cooldown. */
  private readonly deferred = new Map<string, Deferred>()
  private readonly observations = new Map<string, { target: SlotTarget; highWater: Map<string, Observation> }>()
  private readonly listeners = new Set<() => void>()
  private snapshot: SlotSnapshot = EMPTY_RADAR_SLOTS

  constructor(private readonly client: SlotClient) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): SlotSnapshot => this.snapshot

  setTargets(consumer: symbol, targets: readonly SlotTarget[]) {
    if (targets.length) this.demands.set(consumer, targets)
    else this.demands.delete(consumer)
    this.reconcile()
  }

  private reconcile() {
    const candidates = new Map<string, SlotTarget>()
    for (const list of this.demands.values()) {
      for (const target of list) {
        if (target.device.presence !== "online") continue
        const prior = candidates.get(target.key)
        if (!prior || (target.active && !prior.active)) candidates.set(target.key, target)
      }
    }
    for (const [key, excluded] of this.deferred) {
      const current = candidates.get(key)
      if (!current || !sameSlotTarget(excluded.target, current) ||
        (excluded.reason === "empty" && current.active)) {
        if (excluded.timer !== undefined) clearTimeout(excluded.timer)
        this.deferred.delete(key)
      }
    }
    for (const [key, history] of this.observations) {
      const current = candidates.get(key)
      if (!current || !sameSlotTarget(history.target, current)) this.observations.delete(key)
    }

    // Prefer active sessions; preserve existing streams within the same priority tier.
    const ranked = [...candidates.values()].sort((a, b) =>
      Number(Boolean(b.active)) - Number(Boolean(a.active)) ||
      Number(this.streams.has(b.key)) - Number(this.streams.has(a.key))
    )
    const wanted = new Map<string, SlotTarget>()
    const byDevice = new Map<string, number>()
    for (const target of ranked) {
      if (wanted.size >= MAX_RADAR_SLOT_STREAMS) break
      if (this.deferred.has(target.key)) continue
      const count = byDevice.get(target.device.id) ?? 0
      if (count >= MAX_RADAR_DEVICE_SLOT_STREAMS) continue
      wanted.set(target.key, target)
      byDevice.set(target.device.id, count + 1)
    }
    for (const [key, stream] of this.streams) {
      const target = wanted.get(key)
      if (target && sameSlotTarget(stream.target, target)) continue
      this.streams.delete(key)
      stream.controller.abort()
      this.publish(key, stream.target, undefined)
    }
    for (const [key, target] of wanted) {
      if (this.streams.has(key)) continue
      const highWater = this.observations.get(key)?.highWater ?? new Map<string, Observation>()
      this.observations.set(key, { target, highWater })
      const stream = { target, controller: new AbortController(), highWater }
      this.streams.set(key, stream)
      void this.watch(stream)
    }
  }

  private publish(key: string, target: SlotTarget, team: Team | undefined) {
    const previous = this.snapshot.get(key)?.team
    if (!previous && !team) return
    if (previous && team && previous.members.length === team.members.length &&
      previous.members.every((m, i) => m.id === team.members[i].id && m.name === team.members[i].name && m.phase === team.members[i].phase)) return
    const next = new Map(this.snapshot)
    if (team) next.set(key, { target, team })
    else next.delete(key)
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }

  private defer({ target, controller }: Stream, reason: Deferred["reason"]) {
    if (controller.signal.aborted) return
    // A real running session may wait arbitrarily long before spawning its first member.
    if (reason === "empty" && [...this.demands.values()].some((list) => list.some((t) => t.key === target.key && t.active))) return
    const deferred: Deferred = { target, reason }
    if (reason === "transient") {
      deferred.timer = setTimeout(() => {
        if (this.deferred.get(target.key) !== deferred) return
        this.deferred.delete(target.key)
        this.reconcile()
      }, RADAR_OPEN_RETRY_COOLDOWN_MS)
    }
    this.deferred.set(target.key, deferred)
    this.reconcile()
  }

  private async watch(stream: Stream) {
    const { target, controller, highWater } = stream
    const { signal } = controller
    let attempt = 0
    let snapshotMisses = 0
    while (!signal.aborted) {
      const started = Date.now()
      let members: Map<string, Observation> | undefined
      let terminal = false
      // Older relays may leave an unsupported stream silently pending. Do not let it block later follows.
      let timeout = setTimeout(() => this.defer(stream, "transient"), RADAR_FIRST_SNAPSHOT_MS)
      const cancelStartupTimer = () => clearTimeout(timeout)
      signal.addEventListener("abort", cancelStartupTimer, { once: true })
      try {
        // Request only timeline slot summaries; never subscribe to a slot's timeline or the conversation.
        for await (const event of this.client.watchSessionSlots(target.device, target.sessionId, ["timeline"], signal, { unsupported: "throw" })) {
          if (signal.aborted) return
          if (event.type === "slots_snapshot" && Array.isArray(event.slots)) {
            if (!members) {
              cancelStartupTimer()
              // Some legacy relays emulate support with a static or empty snapshot.
              // Give a genuine stream time to announce a member, then yield its slot.
              timeout = setTimeout(() => this.defer(stream, "empty"), RADAR_EMPTY_SUMMARY_GRACE_MS)
            }
            const next = new Map<string, Observation>()
            for (const slot of event.slots) upsertMember(next, highWater, slot, true)
            members = next
          } else if (members && event.type === "slot_summary_upsert") {
            upsertMember(members, highWater, event.slot)
          } else if (members && event.type === "slot_deleted") {
            members.delete(event.slot_id)
          } else {
            // Delta before the first snapshot / unknown event shape is not initial state.
            continue
          }
          const observed = Array.from(members.values(), ({ member }) => member)
          if (observed.length) cancelStartupTimer()
          // An empty snapshot can also mean the runtime provides no subagent data. It is not evidence of completion.
          this.publish(target.key, target, observed.length ? { known: true, members: observed } : undefined)
        }
      } catch (error) {
        terminal = isUnsupportedSlotsMethodError(error) || isTerminalStreamError(error)
      } finally {
        cancelStartupTimer()
        signal.removeEventListener("abort", cancelStartupTimer)
      }
      if (signal.aborted) return
      this.publish(target.key, target, undefined)
      snapshotMisses = members ? 0 : snapshotMisses + 1
      if (terminal || snapshotMisses >= MAX_SNAPSHOT_MISSES) {
        this.defer(stream, terminal ? "terminal" : "transient")
        return
      }
      if (Date.now() - started >= RESET_BACKOFF_MS) attempt = 0
      const outcome = await sleepAbortableWithWake(jitteredBackoffMs(++attempt, 1_000, 30_000), signal)
      if (outcome === "woken") attempt = 0
    }
  }
}

const pools = new WeakMap<SlotClient, RadarSlotPool>()

export function getRadarSlotPool(client: SlotClient): RadarSlotPool {
  const existing = pools.get(client)
  if (existing) return existing
  const pool = new RadarSlotPool(client)
  pools.set(client, pool)
  return pool
}
