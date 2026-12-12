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

import type { MobileBridge } from "./bridge"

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

    this.bridgeState = createAapSessionBridgeState()
    const device = { id: deviceId, name: deviceId }
    const uiEvents = reduceAapWatchEventToUiEvents(
      this.bridgeState,
      { type: "snapshot", snapshot },
      device
    )
    for (const ev of uiEvents) {
      this.store.apply(ev)
    }

    if (isSameEpochReconnect) {
      const incoming = this.store.get()
      const firstIncomingSeq = incoming.messages[0]?.seq
      if (firstIncomingSeq !== undefined) {
        const preservedOlder = prevTimeline.messages.filter((m) => m.seq < firstIncomingSeq)
        if (preservedOlder.length > 0) {
          this.store.prependOlder(preservedOlder, prevTimeline.has_more)
        }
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
