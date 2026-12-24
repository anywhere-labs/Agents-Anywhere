import {
  CoalescingWatchQueue,
  projectSessionForWatch,
  type AapHandler,
  type CallOptions,
  type ID,
  type Session,
  type SlotKind,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type WatchEvent,
} from "@anywhere-labs/aap";

import {
  StreamEventCoalescer,
  classifySlotWatchEvent,
  classifyWatchEvent,
  coalesceAsyncStream,
} from "../stream-coalescer.js";
import { INITIAL_SNAPSHOT_DEFAULT_TURNS } from "../timeline-budget.js";
import { noop, type AgentRuntime, type Bus, type LegacySlotBusEvent, type MetaBusEvent } from "./types.js";

export interface WatchSessionStreamDeps {
  passive: boolean;
  agentId: string;
  composite: string;
  childId: string;
  rt: AgentRuntime;
  handler: AapHandler;
  params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] };
  ctx: CallOptions;
  streamThrottleMs: number;
  watchMaxBufferedFrames: number;
  watchMaxBufferedBytes: number;
  metaBus: Bus<MetaBusEvent>;
  legacySlotBus: Bus<LegacySlotBusEvent>;
  legacyForwardedSlotIds: Map<string, Set<string>>;
  mapWatchEvent: (
    agentId: string,
    composite: string,
    ev: WatchEvent,
    options?: { includeCommands?: boolean; slotKinds?: readonly SlotKind[] },
  ) => WatchEvent | null;
  rememberObservedCaps: (rt: AgentRuntime, session: Session) => void;
  onSessionWatchEnter: (composite: string) => void;
  onSessionWatchExit: (composite: string, rt: AgentRuntime, childId: string) => void;
}

/**
 * Streams a single session's live AAP watch events with leading-edge coalescing, backpressure snapshot
 * degradation, metadata overlay merging from `metaBus`, and legacy slot-kind forwarding.
 */
export async function* streamWatchedSession(deps: WatchSessionStreamDeps): AsyncIterable<WatchEvent> {
  const {
    passive,
    agentId,
    composite,
    childId,
    rt,
    handler,
    params,
    ctx,
    streamThrottleMs,
    watchMaxBufferedFrames,
    watchMaxBufferedBytes,
    metaBus,
    legacySlotBus,
    legacyForwardedSlotIds,
    mapWatchEvent,
    rememberObservedCaps,
    onSessionWatchEnter,
    onSessionWatchExit,
  } = deps;

  const includeCommands = params.include_commands !== false;
  const projection = {
    includeCommands,
    ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
  };

  const inner = new AbortController();
  const childIter = handler
    .watchSession(
      {
        session_id: childId,
        max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS,
        ...(params.include_commands !== undefined ? { include_commands: params.include_commands } : {}),
        ...(params.slot_kinds !== undefined ? { slot_kinds: params.slot_kinds } : {}),
      },
      { signal: inner.signal },
    )
    [Symbol.asyncIterator]();

  const metaQueue = new CoalescingWatchQueue<WatchEvent>({
    maxBufferedFrames: watchMaxBufferedFrames,
    maxBufferedBytes: watchMaxBufferedBytes,
    isTerminalEvent: (ev) => ev.type === "session_deleted",
  });
  const coalescer = new StreamEventCoalescer<WatchEvent>({
    throttleMs: streamThrottleMs,
    maxBufferedFrames: watchMaxBufferedFrames,
    maxBufferedBytes: watchMaxBufferedBytes,
  });
  let ready = false;
  const childState: {
    inFlight: boolean;
    done: boolean;
    result: { kind: "value"; res: IteratorResult<WatchEvent> } | { kind: "error"; err: unknown } | null;
  } = {
    inFlight: false,
    done: false,
    result: null,
  };
  let wakeLoop: (() => void) | null = null;
  let flushTimer: NodeJS.Timeout | null = null;
  const clearFlushTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };
  const notifyLoop = () => {
    const w = wakeLoop;
    wakeLoop = null;
    w?.();
  };
  const onAbort = () => {
    clearFlushTimer();
    inner.abort();
    notifyLoop();
  };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal?.aborted) inner.abort();

  const unsubscribe = metaBus.subscribe((e) => {
    if (e.composite !== composite) return;
    const ev: WatchEvent = e.session
      ? { type: "session_upsert", session: projectSessionForWatch(e.session, includeCommands) }
      : { type: "session_deleted", session_id: composite };
    metaQueue.push(ev);
    if (ready) notifyLoop();
  });

  const ensureChildNext = () => {
    if (childState.inFlight || childState.result !== null || childState.done || inner.signal.aborted) return;
    childState.inFlight = true;
    childIter.next().then(
      (res) => {
        childState.inFlight = false;
        childState.result = { kind: "value", res };
        notifyLoop();
      },
      (err) => {
        childState.inFlight = false;
        childState.result = { kind: "error", err };
        notifyLoop();
      },
    );
  };

  if (!passive) {
    onSessionWatchEnter(composite);
  }
  try {
    while (!inner.signal.aborted) {
      if (ready) {
        const metaEv = metaQueue.shiftBuffered();
        if (metaEv) {
          if (metaEv.type === "session_deleted") {
            clearFlushTimer();
            coalescer.clear();
            legacyForwardedSlotIds.delete(composite);
            yield metaEv;
            return;
          }
          yield metaEv;
          continue;
        }
      }

      coalescer.flushDue();
      const readyEv = coalescer.shiftReady();
      if (readyEv) {
        if (!coalescer.hasPending) clearFlushTimer();
        yield readyEv;
        if (!ready) ready = true;
        if (readyEv.type === "session_deleted") {
          legacyForwardedSlotIds.delete(composite);
          return;
        }
        continue;
      }

      if (childState.result !== null) {
        const settled = childState.result;
        childState.result = null;
        if (settled.kind === "error") {
          if (inner.signal.aborted) return;
          clearFlushTimer();
          coalescer.flushAll();
          let pendingEv = coalescer.shiftReady();
          while (pendingEv) {
            yield pendingEv;
            if (!ready) ready = true;
            pendingEv = coalescer.shiftReady();
          }
          throw settled.err;
        }
        if (settled.res.done) {
          childState.done = true;
          clearFlushTimer();
          coalescer.flushAll();
          continue;
        }
        const ev = settled.res.value;
        if (ev.type === "snapshot") rememberObservedCaps(rt, ev.snapshot.session);
        else if (ev.type === "session_upsert") rememberObservedCaps(rt, ev.session);
        if (projection.slotKinds) {
          if (ev.type === "slot_summary_upsert" && !projection.slotKinds.includes(ev.slot.kind)) {
            let set = legacyForwardedSlotIds.get(composite);
            if (!set) {
              set = new Set();
              legacyForwardedSlotIds.set(composite, set);
            }
            set.add(ev.slot.id);
            legacySlotBus.emit({ composite, event: { type: "slot_summary_upsert", slot: ev.slot } });
          } else if (ev.type === "slot_deleted" && legacyForwardedSlotIds.get(composite)?.delete(ev.slot_id)) {
            legacySlotBus.emit({ composite, event: { type: "slot_deleted", slot_id: ev.slot_id } });
          }
        }
        const mapped = mapWatchEvent(agentId, composite, ev, projection);
        if (mapped) {
          coalescer.push(mapped, classifyWatchEvent(mapped));
        } else if (!ready) {
          ready = true;
        }
        continue;
      }

      if (childState.done) return;

      ensureChildNext();
      const waitMs = coalescer.msUntilFlush();
      if (waitMs !== null) {
        if (waitMs === 0) {
          coalescer.flushDue();
          continue;
        }
        clearFlushTimer();
        flushTimer = setTimeout(() => {
          flushTimer = null;
          notifyLoop();
        }, waitMs);
      } else {
        clearFlushTimer();
      }

      if (
        childState.result !== null ||
        coalescer.hasReady ||
        (ready && metaQueue.bufferedFrames > 0) ||
        inner.signal.aborted
      ) {
        continue;
      }
      await new Promise<void>((resolve) => {
        wakeLoop = resolve;
      });
    }
  } finally {
    clearFlushTimer();
    coalescer.clear();
    unsubscribe();
    metaQueue.abort();
    inner.abort();
    void childIter.return?.().catch(noop);
    ctx.signal?.removeEventListener("abort", onAbort);
    if (!passive) {
      onSessionWatchExit(composite, rt, childId);
    }
  }
}

export interface WatchSlotsStreamDeps {
  passive: boolean;
  composite: string;
  childId: string;
  handler: AapHandler;
  params: { session_id: ID; kinds?: SlotKind[] };
  ctx: CallOptions;
  watchMaxBufferedFrames: number;
  watchMaxBufferedBytes: number;
  legacySlotBus: Bus<LegacySlotBusEvent>;
  onWatcherEnter: () => void;
  onWatcherExit: () => void;
}

export async function* streamWatchedSlots(deps: WatchSlotsStreamDeps): AsyncIterable<SlotsWatchEvent> {
  const {
    passive,
    composite,
    childId,
    handler,
    params,
    ctx,
    watchMaxBufferedFrames,
    watchMaxBufferedBytes,
    legacySlotBus,
    onWatcherEnter,
    onWatcherExit,
  } = deps;

  const kindSet = params.kinds ? new Set(params.kinds) : null;
  const inner = new AbortController();
  const childIter = handler
    .watchSlots({ ...params, session_id: childId }, { signal: inner.signal })
    [Symbol.asyncIterator]();
  const legacyQueue = new CoalescingWatchQueue<SlotsWatchEvent>({
    maxBufferedFrames: watchMaxBufferedFrames,
    maxBufferedBytes: watchMaxBufferedBytes,
  });
  let ready = false;
  const childState: {
    inFlight: boolean;
    done: boolean;
    result: { kind: "value"; res: IteratorResult<SlotsWatchEvent> } | { kind: "error"; err: unknown } | null;
  } = {
    inFlight: false,
    done: false,
    result: null,
  };
  let wakeLoop: (() => void) | null = null;
  const notifyLoop = () => {
    const w = wakeLoop;
    wakeLoop = null;
    w?.();
  };
  const onAbort = () => {
    inner.abort();
    notifyLoop();
  };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal?.aborted) inner.abort();

  const unsubscribeLegacy = legacySlotBus.subscribe((e) => {
    if (e.composite !== composite) return;
    if (e.event.type === "slot_summary_upsert" && kindSet && !kindSet.has(e.event.slot.kind)) return;
    legacyQueue.push(e.event);
    if (ready) notifyLoop();
  });

  const ensureChildNext = () => {
    if (childState.inFlight || childState.result !== null || childState.done || inner.signal.aborted) return;
    childState.inFlight = true;
    childIter.next().then(
      (res) => {
        childState.inFlight = false;
        childState.result = { kind: "value", res };
        notifyLoop();
      },
      (err) => {
        childState.inFlight = false;
        childState.result = { kind: "error", err };
        notifyLoop();
      },
    );
  };

  if (!passive) onWatcherEnter();
  try {
    while (!inner.signal.aborted) {
      if (ready) {
        const legacyEv = legacyQueue.shiftBuffered();
        if (legacyEv) {
          yield legacyEv;
          continue;
        }
      }
      if (childState.result !== null) {
        const settled = childState.result;
        childState.result = null;
        if (settled.kind === "error") {
          if (inner.signal.aborted) return;
          throw settled.err;
        }
        if (settled.res.done) {
          childState.done = true;
          return;
        }
        if (!ready) ready = true;
        yield settled.res.value;
        continue;
      }
      if (childState.done) return;
      ensureChildNext();
      if (childState.result !== null || (ready && legacyQueue.bufferedFrames > 0) || inner.signal.aborted) {
        continue;
      }
      await new Promise<void>((resolve) => {
        wakeLoop = resolve;
      });
    }
  } finally {
    unsubscribeLegacy();
    legacyQueue.abort();
    inner.abort();
    void childIter.return?.().catch(noop);
    ctx.signal?.removeEventListener("abort", onAbort);
    if (!passive) onWatcherExit();
  }
}

export interface WatchSlotStreamDeps {
  passive: boolean;
  composite: string;
  childId: string;
  handler: AapHandler;
  params: { session_id: ID; slot_id: ID; max_turns?: number };
  ctx: CallOptions;
  streamThrottleMs: number;
  watchMaxBufferedFrames: number;
  watchMaxBufferedBytes: number;
  mapSlotEvent: (composite: string, ev: SlotWatchEvent) => SlotWatchEvent;
  onWatcherEnter: () => void;
  onWatcherExit: () => void;
}

export async function* streamWatchedSlot(deps: WatchSlotStreamDeps): AsyncIterable<SlotWatchEvent> {
  const {
    passive,
    composite,
    childId,
    handler,
    params,
    ctx,
    streamThrottleMs,
    watchMaxBufferedFrames,
    watchMaxBufferedBytes,
    mapSlotEvent,
    onWatcherEnter,
    onWatcherExit,
  } = deps;

  if (!passive) onWatcherEnter();
  try {
    const raw = handler.watchSlot(
      { ...params, session_id: childId, max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS },
      ctx,
    );
    const mappedSource: AsyncIterable<SlotWatchEvent> = {
      async *[Symbol.asyncIterator]() {
        for await (const ev of raw) {
          yield mapSlotEvent(composite, ev);
        }
      },
    };
    let seenInitialSnapshot = false;
    for await (const ev of coalesceAsyncStream(mappedSource, {
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      throttleMs: streamThrottleMs,
      maxBufferedFrames: watchMaxBufferedFrames,
      maxBufferedBytes: watchMaxBufferedBytes,
      classify: (item) => {
        const directive = classifySlotWatchEvent(item, seenInitialSnapshot);
        if (item.type === "slot_snapshot" && !seenInitialSnapshot) {
          seenInitialSnapshot = true;
        }
        return directive;
      },
      isTerminal: (item) => item.type === "slot_deleted",
    })) {
      yield ev;
    }
  } finally {
    if (!passive) onWatcherExit();
  }
}
