/**
 * `HubSessionStreams`: coalesced AAP streaming pipelines (`watchAgents`, `watchSessions`,
 * `watchSession`, `watchSlots`, `watchSlot`) with meta-overlay merging, backpressure bounds,
 * and external-watcher tracking for `MultiAgentAapHub`.
 */

import {
  CoalescingWatchQueue,
  projectSessionForWatch,
  type AgentsWatchEvent,
  type CallOptions,
  type ID,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type WatchEvent,
} from "@anywhere-labs/aap";

import { canonicalizePath } from "../../../common/paths.js";
import type { StateDb } from "../../../storage/state-db.js";
import type { HubEventBus } from "../hub-cordis.js";
import type { SessionInteractionWatcher } from "../session-interaction-watcher.js";
import {
  StreamEventCoalescer,
  classifySlotWatchEvent,
  classifyWatchEvent,
  coalesceAsyncStream,
} from "../stream-coalescer.js";
import { INITIAL_SNAPSHOT_DEFAULT_TURNS } from "../timeline-budget.js";
import type { HubRuntimeCoordinator } from "./hub-runtime-coordinator.js";
import type { HubSessionIndex } from "./hub-session-index.js";
import type { HubSessionOverlay } from "./hub-session-overlay.js";
import { noop, type SessionNotificationEvent } from "./hub-types.js";

export interface HubSessionStreamsOptions {
  readonly stateDb: StateDb;
  readonly hubBus: HubEventBus;
  readonly runtimeCoordinator: HubRuntimeCoordinator;
  readonly sessionIndex: HubSessionIndex;
  readonly overlay: HubSessionOverlay;
  readonly interactionWatcher: SessionInteractionWatcher;
  readonly sessionWatchers: Map<string, number>;
  readonly onSessionNotification?: (event: SessionNotificationEvent) => void;
  readonly watchMaxBufferedFrames: number;
  readonly watchMaxBufferedBytes: number;
  readonly streamThrottleMs: number;
}

export class HubSessionStreams {
  private readonly stateDb: StateDb;
  private readonly hubBus: HubEventBus;
  private readonly runtimeCoordinator: HubRuntimeCoordinator;
  private readonly sessionIndex: HubSessionIndex;
  private readonly overlay: HubSessionOverlay;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly sessionWatchers: Map<string, number>;
  private readonly onSessionNotification: ((event: SessionNotificationEvent) => void) | undefined;
  private readonly watchMaxBufferedFrames: number;
  private readonly watchMaxBufferedBytes: number;
  private readonly streamThrottleMs: number;

  constructor(options: HubSessionStreamsOptions) {
    this.stateDb = options.stateDb;
    this.hubBus = options.hubBus;
    this.runtimeCoordinator = options.runtimeCoordinator;
    this.sessionIndex = options.sessionIndex;
    this.overlay = options.overlay;
    this.interactionWatcher = options.interactionWatcher;
    this.sessionWatchers = options.sessionWatchers;
    this.onSessionNotification = options.onSessionNotification;
    this.watchMaxBufferedFrames = options.watchMaxBufferedFrames;
    this.watchMaxBufferedBytes = options.watchMaxBufferedBytes;
    this.streamThrottleMs = options.streamThrottleMs;
  }

  async *watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    const passive = !this.runtimeCoordinator.touch();
    const queue = new CoalescingWatchQueue<AgentsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      buildSnapshot: () => ({ type: "agents_snapshot", agents: this.runtimeCoordinator.allDescriptors() }),
    });
    const unsubscribe = this.hubBus.on("agents", (e) => queue.push(e));
    queue.observeAbort(ctx.signal);
    if (!passive) this.runtimeCoordinator.activeWatchers++;
    try {
      queue.push({ type: "agents_snapshot", agents: this.runtimeCoordinator.allDescriptors() });
      for await (const ev of queue) yield ev;
    } finally {
      unsubscribe();
      queue.abort();
      if (!passive) {
        this.runtimeCoordinator.activeWatchers--;
        this.runtimeCoordinator.noteLastActivityNow();
      }
    }
  }

  async *watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    const passive = !this.runtimeCoordinator.touch();
    const cwd = params.cwd ? canonicalizePath(params.cwd) : undefined;
    const queue = new CoalescingWatchQueue<SessionsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      buildSnapshot: () => ({
        type: "sessions_snapshot",
        sessions: this.sessionIndex.listViews({ agent: params.agent, cwd: params.cwd }),
      }),
    });
    const unsubscribe = this.hubBus.on("sessions", ({ event, agentId, cwd: eventCwd }) => {
      if (params.agent && agentId !== params.agent) return;
      if (cwd && event.type === "session_upsert" && (eventCwd ? canonicalizePath(eventCwd) : undefined) !== cwd) {
        return;
      }
      queue.push(event);
    });
    queue.observeAbort(ctx.signal);
    if (!passive) this.runtimeCoordinator.activeWatchers++;
    try {
      const initial = this.sessionIndex.listViews({ agent: params.agent, cwd: params.cwd });
      for (const s of initial) {
        if (!this.sessionIndex.lastSummaryViewJson.has(s.id)) {
          this.sessionIndex.lastSummaryViewJson.set(s.id, this.sessionIndex.summaryDiffKey(s));
        }
      }
      queue.push({ type: "sessions_snapshot", sessions: initial });
      for await (const ev of queue) yield ev;
    } finally {
      unsubscribe();
      queue.abort();
      if (!passive) {
        this.runtimeCoordinator.activeWatchers--;
        this.runtimeCoordinator.noteLastActivityNow();
      }
    }
  }

  async *watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    const passive = !this.runtimeCoordinator.touch();
    const composite = params.session_id;
    const { agentId, childId } = this.sessionIndex.parseSessionId(composite);
    const rt = await this.runtimeCoordinator.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.sessionIndex.alignSession(
      rt,
      composite,
      childId,
      (r) => this.runtimeCoordinator.handlerOf(r),
      ctx.signal,
    );
    if (ctx.signal?.aborted) return;
    const handler = this.runtimeCoordinator.handlerOf(rt);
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
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      isTerminalEvent: (ev) => ev.type === "session_deleted",
    });
    const coalescer = new StreamEventCoalescer<WatchEvent>({
      throttleMs: this.streamThrottleMs,
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
    });
    let ready = false;
    const childState: {
      inFlight: boolean;
      done: boolean;
      result: { kind: "value"; res: IteratorResult<WatchEvent> } | { kind: "error"; err: unknown } | null;
    } = { inFlight: false, done: false, result: null };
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

    const unsubscribe = this.hubBus.on("meta", (e) => {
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
      this.runtimeCoordinator.activeWatchers++;
      this.sessionWatchers.set(composite, (this.sessionWatchers.get(composite) ?? 0) + 1);
      this.interactionWatcher.setExternalWatchActive(composite, true);
      const meta = this.stateDb.getSessionMeta(composite);
      if (meta?.unread) {
        this.stateDb.updateSessionMeta(composite, { unread: false });
        this.sessionIndex.notifySessionMetaChanged(composite);
      }
    }
    try {
      while (!inner.signal.aborted) {
        if (ready) {
          const metaEv = metaQueue.shiftBuffered();
          if (metaEv) {
            if (metaEv.type === "session_deleted") {
              clearFlushTimer();
              coalescer.clear();
              this.overlay.legacyForwardedSlotIds.delete(composite);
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
            this.overlay.legacyForwardedSlotIds.delete(composite);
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
          if (ev.type === "snapshot") this.runtimeCoordinator.rememberObservedCaps(rt, ev.snapshot.session);
          else if (ev.type === "session_upsert") this.runtimeCoordinator.rememberObservedCaps(rt, ev.session);
          if (projection.slotKinds) {
            if (ev.type === "slot_summary_upsert" && !projection.slotKinds.includes(ev.slot.kind)) {
              let set = this.overlay.legacyForwardedSlotIds.get(composite);
              if (!set) {
                set = new Set();
                this.overlay.legacyForwardedSlotIds.set(composite, set);
              }
              set.add(ev.slot.id);
              this.hubBus.emit("legacySlot", { composite, event: { type: "slot_summary_upsert", slot: ev.slot } });
            } else if (ev.type === "slot_deleted" && this.overlay.legacyForwardedSlotIds.get(composite)?.delete(ev.slot_id)) {
              this.hubBus.emit("legacySlot", { composite, event: { type: "slot_deleted", slot_id: ev.slot_id } });
            }
          }
          const mapped = this.overlay.mapWatchEvent(agentId, composite, ev, projection);
          if (mapped) coalescer.push(mapped, classifyWatchEvent(mapped));
          else if (!ready) ready = true;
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
        this.runtimeCoordinator.activeWatchers--;
        const n = (this.sessionWatchers.get(composite) ?? 1) - 1;
        if (n <= 0) {
          this.sessionWatchers.delete(composite);
          this.interactionWatcher.setExternalWatchActive(composite, false);
          const liveChild = rt.childSessions.get(childId);
          if (
            this.onSessionNotification &&
            !this.runtimeCoordinator.isDisposed() &&
            rt.process.handler &&
            liveChild &&
            (liveChild.status === "running" || liveChild.status === "waiting_interaction")
          ) {
            this.interactionWatcher.track(composite, rt.id, childId, rt.process.handler);
          }
        } else {
          this.sessionWatchers.set(composite, n);
        }
        this.runtimeCoordinator.noteLastActivityNow();
      }
    }
  }

  async *watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    const passive = !this.runtimeCoordinator.touch();
    const composite = params.session_id;
    const { agentId, childId } = this.sessionIndex.parseSessionId(composite);
    const rt = await this.runtimeCoordinator.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.sessionIndex.alignSession(
      rt,
      composite,
      childId,
      (r) => this.runtimeCoordinator.handlerOf(r),
      ctx.signal,
    );
    if (ctx.signal?.aborted) return;
    const handler = this.runtimeCoordinator.handlerOf(rt);
    const kindSet = params.kinds ? new Set(params.kinds) : null;

    const inner = new AbortController();
    const childIter = handler
      .watchSlots({ ...params, session_id: childId }, { signal: inner.signal })
      [Symbol.asyncIterator]();
    const legacyQueue = new CoalescingWatchQueue<SlotsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
    });
    let ready = false;
    const childState: {
      inFlight: boolean;
      done: boolean;
      result: { kind: "value"; res: IteratorResult<SlotsWatchEvent> } | { kind: "error"; err: unknown } | null;
    } = { inFlight: false, done: false, result: null };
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

    const unsubscribeLegacy = this.hubBus.on("legacySlot", (e) => {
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

    if (!passive) this.runtimeCoordinator.activeWatchers++;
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
      if (!passive) {
        this.runtimeCoordinator.activeWatchers--;
        this.runtimeCoordinator.noteLastActivityNow();
      }
    }
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    const passive = !this.runtimeCoordinator.touch();
    const { agentId, childId } = this.sessionIndex.parseSessionId(params.session_id);
    const rt = await this.runtimeCoordinator.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.sessionIndex.alignSession(rt, params.session_id, childId, (r) =>
      this.runtimeCoordinator.handlerOf(r),
    );
    if (ctx.signal?.aborted) return;
    const handler = this.runtimeCoordinator.handlerOf(rt);
    if (!passive) this.runtimeCoordinator.activeWatchers++;
    try {
      const raw = handler.watchSlot(
        { ...params, session_id: childId, max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS },
        ctx,
      );
      const overlay = this.overlay;
      const mappedSource: AsyncIterable<SlotWatchEvent> = {
        async *[Symbol.asyncIterator]() {
          for await (const ev of raw) {
            yield overlay.mapSlotEvent(params.session_id, ev);
          }
        },
      };
      let seenInitialSnapshot = false;
      for await (const ev of coalesceAsyncStream(mappedSource, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        throttleMs: this.streamThrottleMs,
        maxBufferedFrames: this.watchMaxBufferedFrames,
        maxBufferedBytes: this.watchMaxBufferedBytes,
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
      if (!passive) {
        this.runtimeCoordinator.activeWatchers--;
        this.runtimeCoordinator.noteLastActivityNow();
      }
    }
  }
}
