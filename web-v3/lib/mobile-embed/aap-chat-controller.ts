// Pure state controller bridging raw AAP v0.1 frames (`aap.snapshot`, `aap.event`, `aap.older`, `aap.cached`)
// over `aa.native/3` into `web-v3`'s `TimelineStore` via `timeline-adapter.ts`.

import {
  createAapSessionBridgeState,
  mapAapTurnsToMessages,
  reduceAapWatchEventToUiEvents,
  turnSeqFromGlobalSeq,
  type AapSessionBridgeState,
} from "@/lib/aap/timeline-adapter"
import {
  mergeTimelineSlice,
  type AapSnapshot,
  type AapWatchEvent,
  type TimelineSlice,
} from "@/lib/aap/web-client"
import { TimelineStore } from "@/lib/timeline/store"
import type { Message } from "@/lib/types/v3"

import type { MobileBridge } from "./bridge"

function sameMessageContent(a: Message, b: Message): boolean {
  if (a === b) return true
  if (a.role !== b.role || a.id !== b.id || a.seq !== b.seq) return false
  if (a.role === "user" && b.role === "user") {
    if (
      a.turn_id !== b.turn_id ||
      a.client_msg_id !== b.client_msg_id ||
      a.steered !== b.steered ||
      a.rewindable !== b.rewindable ||
      a.author !== b.author ||
      a.author_platform !== b.author_platform ||
      a.parts.length !== b.parts.length
    ) {
      return false
    }
    for (let i = 0; i < a.parts.length; i++) {
      const pa = a.parts[i]!
      const pb = b.parts[i]!
      if (pa.type !== pb.type) return false
      if (pa.type === "text" && pb.type === "text") {
        if (pa.text !== pb.text) return false
      } else if (JSON.stringify(pa) !== JSON.stringify(pb)) {
        return false
      }
    }
    return true
  }
  if (a.role === "assistant" && b.role === "assistant") {
    if (
      a.turn_id !== b.turn_id ||
      a.done !== b.done ||
      a.interrupted !== b.interrupted ||
      a.subagent_id !== b.subagent_id ||
      a.parts.length !== b.parts.length
    ) {
      return false
    }
    for (let i = 0; i < a.parts.length; i++) {
      const pa = a.parts[i]!
      const pb = b.parts[i]!
      if (pa.type !== pb.type) return false
      if ((pa.type === "text" && pb.type === "text") || (pa.type === "thinking" && pb.type === "thinking")) {
        if (pa.text !== pb.text) return false
      } else if (JSON.stringify(pa) !== JSON.stringify(pb)) {
        return false
      }
    }
    return true
  }
  return false
}

export interface ChatMetaState {
  deviceId: string
  sessionId: string
  loaded: boolean
  stale: boolean
}

const EMPTY_META: ChatMetaState = {
  deviceId: "",
  sessionId: "",
  loaded: false,
  stale: false,
}

export class AapChatController {
  readonly store = new TimelineStore()
  private bridgeState: AapSessionBridgeState = createAapSessionBridgeState()
  private meta: ChatMetaState = EMPTY_META
  private readonly metaListeners = new Set<() => void>()
  private readonly bridge: MobileBridge
  private unsubscribes: Array<() => void> = []

  constructor(bridge: MobileBridge) {
    this.bridge = bridge
  }

  getMeta = (): ChatMetaState => this.meta

  subscribeMeta = (listener: () => void): (() => void) => {
    this.metaListeners.add(listener)
    return () => {
      this.metaListeners.delete(listener)
    }
  }

  private setMeta(next: ChatMetaState): void {
    if (
      next.deviceId === this.meta.deviceId &&
      next.sessionId === this.meta.sessionId &&
      next.loaded === this.meta.loaded &&
      next.stale === this.meta.stale
    ) {
      return
    }
    this.meta = next
    for (const listener of [...this.metaListeners]) listener()
  }

  private matchesActive(deviceId: string, sessionId: string): boolean {
    if (!this.meta.deviceId || !this.meta.sessionId) return true
    return this.meta.deviceId === deviceId && this.meta.sessionId === sessionId
  }

  bind(): () => void {
    this.unbind()
    this.unsubscribes = [
      this.bridge.on("aap.snapshot", (msg) => {
        this.applySnapshot(msg.device_id, msg.session_id, msg.snapshot, { stale: false })
      }),
      this.bridge.on("aap.cached", (msg) => {
        this.applySnapshot(msg.device_id, msg.session_id, msg.snapshot, { stale: msg.stale !== false })
      }),
      this.bridge.on("aap.event", (msg) => {
        this.applyEvent(msg.device_id, msg.session_id, msg.event)
      }),
      this.bridge.on("aap.older", (msg) => {
        this.applyOlder(msg.device_id, msg.session_id, msg.slice)
      }),
    ]
    return () => this.unbind()
  }

  unbind(): void {
    for (const off of this.unsubscribes) off()
    this.unsubscribes = []
    this.store.cancelBatch()
  }

  resetForSession(deviceId: string, sessionId: string): void {
    if (this.meta.deviceId === deviceId && this.meta.sessionId === sessionId) {
      return
    }
    this.bridgeState = createAapSessionBridgeState()
    this.store.reset()
    this.setMeta({
      deviceId,
      sessionId,
      loaded: false,
      stale: false,
    })
  }

  applySnapshot(
    deviceId: string,
    sessionId: string,
    snapshot: AapSnapshot,
    opts?: { stale?: boolean }
  ): void {
    if (!this.matchesActive(deviceId, sessionId)) return

    // If this is a live watch reconnect for the exact same session & AAP epoch, preserve any older
    // turns the user already scrolled up and loaded so reconnects never wipe history or trigger a reload jump.
    const prevView = this.bridgeState.view
    const prevTimeline = this.store.get()
    const isSameEpochReconnect =
      !opts?.stale &&
      this.meta.loaded &&
      this.meta.deviceId === deviceId &&
      this.meta.sessionId === sessionId &&
      prevView?.session.id === snapshot.session.id &&
      prevView.epoch === snapshot.epoch &&
      prevTimeline.messages.length > 0

    // If a reconnect temporarily delivers an empty `load.state === "loading"` placeholder snapshot for
    // an already-loaded conversation, keep existing turns rendered while updating control/load state
    // so the timeline never flashes blank during post-reconnect hydration.
    if (
      !opts?.stale &&
      this.meta.loaded &&
      this.meta.deviceId === deviceId &&
      this.meta.sessionId === sessionId &&
      snapshot.load.state === "loading" &&
      snapshot.turns.length === 0 &&
      prevTimeline.messages.length > 0
    ) {
      const nextBridge = createAapSessionBridgeState()
      const device = { id: deviceId, name: deviceId }
      const placeholderEvents = reduceAapWatchEventToUiEvents(
        nextBridge,
        { type: "snapshot", snapshot },
        device
      )
      for (const ev of placeholderEvents) {
        if (ev.type === "snapshot") {
          this.store.apply({ type: "control", control: ev.control })
        }
      }
      this.setMeta({
        deviceId,
        sessionId,
        loaded: true,
        stale: false,
      })
      return
    }

    this.bridgeState = createAapSessionBridgeState()
    const device = { id: deviceId, name: deviceId }
    const uiEvents = reduceAapWatchEventToUiEvents(
      this.bridgeState,
      { type: "snapshot", snapshot },
      device
    )

    if (isSameEpochReconnect) {
      const prevById = new Map<string, Message>()
      for (const m of prevTimeline.messages) prevById.set(m.id, m)

      for (const ev of uiEvents) {
        if (ev.type !== "snapshot") {
          this.store.apply(ev)
          continue
        }
        // Reuse exact previous Message references for unchanged items so TurnCache keeps memo hits
        // across reconnects (eliminating full-thread Markdown/Streamdown re-parse stutters), and
        // merge any preserved older turns into a single atomic store commit (zero double-render jump).
        const reusedIncoming = ev.messages.map((m) => {
          const prev = prevById.get(m.id)
          return prev && sameMessageContent(prev, m) ? prev : m
        })
        const firstIncomingSeq = reusedIncoming[0]?.seq
        const preservedOlder =
          firstIncomingSeq !== undefined
            ? prevTimeline.messages.filter((m) => m.seq < firstIncomingSeq)
            : []
        if (preservedOlder.length > 0) {
          this.store.apply({
            ...ev,
            messages: [...preservedOlder, ...reusedIncoming],
            has_more: prevTimeline.has_more,
          })
        } else {
          this.store.apply({ ...ev, messages: reusedIncoming })
        }
      }
    } else {
      for (const ev of uiEvents) {
        this.store.apply(ev)
      }
    }

    this.setMeta({
      deviceId,
      sessionId,
      loaded: true,
      stale: Boolean(opts?.stale),
    })
  }

  applyEvent(deviceId: string, sessionId: string, event: AapWatchEvent): void {
    if (!this.matchesActive(deviceId, sessionId)) return
    const device = { id: deviceId, name: deviceId }
    const uiEvents = reduceAapWatchEventToUiEvents(this.bridgeState, event, device)
    for (const ev of uiEvents) {
      this.store.applyBatched(ev)
    }
    if (event.type === "snapshot") {
      this.setMeta({
        deviceId,
        sessionId,
        loaded: true,
        stale: false,
      })
    }
  }

  applyOlder(deviceId: string, sessionId: string, slice: TimelineSlice): void {
    if (!this.matchesActive(deviceId, sessionId)) return
    const view = this.bridgeState.view
    if (view && slice.epoch === view.epoch) {
      try {
        this.bridgeState.view = mergeTimelineSlice(view, slice)
      } catch {
        // Ignore mismatched epoch slices gracefully.
      }
    }
    if (slice.turns.length > 0) {
      const olderIds: string[] = []
      for (const turn of slice.turns) {
        if (!this.bridgeState.turnIds.includes(turn.id)) olderIds.push(turn.id)
        this.bridgeState.turnIdByMessageId.set(turn.id, turn.id)
        for (const item of turn.items) {
          this.bridgeState.turnIdByMessageId.set(item.id, turn.id)
        }
      }
      if (olderIds.length > 0) {
        this.bridgeState.turnIds = [...olderIds, ...this.bridgeState.turnIds]
      }
    }
    const snapshotCtx = this.bridgeState.view
    const olderMessages = snapshotCtx
      ? mapAapTurnsToMessages(slice.turns, snapshotCtx)
      : []
    this.store.prependOlder(olderMessages, slice.has_more)
  }

  requestLoadOlder(): boolean {
    const timeline = this.store.get()
    if (
      !this.meta.deviceId ||
      !this.meta.sessionId ||
      this.meta.stale ||
      timeline.loadingOlder ||
      !timeline.has_more
    ) {
      return false
    }
    // Always derive `before_turn_seq` from the oldest message currently retained in `TimelineStore`
    // (1:1 with Web v3 `device-tunnel.ts:listMessages`) so head-trimmed turns are never skipped.
    const oldestTurnSeq =
      (timeline.messages[0] ? turnSeqFromGlobalSeq(timeline.messages[0].seq) : undefined) ??
      this.bridgeState.view?.turns[0]?.seq
    const epoch = this.bridgeState.view?.epoch
    this.store.setLoadingOlder(true)
    this.bridge.aapLoadOlder({
      deviceId: this.meta.deviceId,
      sessionId: this.meta.sessionId,
      ...(oldestTurnSeq !== undefined ? { beforeTurnSeq: oldestTurnSeq } : {}),
      ...(epoch ? { epoch } : {}),
    })
    return true
  }

  interact(interactionId: string, actionId: string, input?: unknown): void {
    if (!this.meta.deviceId || !this.meta.sessionId) return
    this.bridge.aapInteract({
      deviceId: this.meta.deviceId,
      sessionId: this.meta.sessionId,
      interactionId,
      actionId,
      ...(input !== undefined ? { input } : {}),
    })
  }

  openSlot(slotId: string): void {
    if (!this.meta.deviceId || !this.meta.sessionId) return
    this.bridge.aapOpenSlot({
      deviceId: this.meta.deviceId,
      sessionId: this.meta.sessionId,
      slotId,
    })
  }
}
