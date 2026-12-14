/**
 * Hub-level per-entity stream coalescing and throttling for `MultiAgentAapHub`.
 *
 * Acts as a universal defensive layer in front of EVERY child agent (native AAP,
 * custom AAP, DSH, and ACP) so poorly adapted or unthrottled servers that emit
 * per-token `item_upsert` or noisy `log` `slot_snapshot` bursts cannot flood the
 * tunnel or client UI.
 *
 * Semantics:
 * - **Leading edge (0ms TTFT)**: The first streaming update after an idle gap emits
 *   immediately and opens a cooldown window (`throttleMs`, default 50ms).
 * - **In-window coalescing**: Subsequent high-frequency updates (`message`, `thinking`,
 *   `in_progress` `tool`, or running `log` `slot_snapshot`) overwrite prior pending
 *   updates for the same entity key in place until the cooldown expires.
 * - **Causal barriers (0ms latency)**: Lifecycle transitions (`turn_upsert`,
 *   `interactions_upsert`, terminal `tool` completion/failure, `user`/`notice`/`slot_ref`
 *   items, non-running `session_upsert` / `slot_summary_upsert`) synchronously flush
 *   pending coalesced updates in arrival order before emitting the barrier.
 * - **Superseding frames**: Full snapshots (`snapshot`, non-log / terminal `slot_snapshot`)
 *   and terminal deletions (`session_deleted`, `slot_deleted`) discard obsolete pending
 *   deltas and emit immediately.
 * - **Independent metadata**: Running `session_upsert` / `slot_summary_upsert`,
 *   `queued_upsert`, `load_upsert`, and `slot_deleted` pass through immediately without
 *   breaking an active streaming throttle window.
 * - **Strict memory bounds & monotonic clock**: Pending entries are capped by frame
 *   and approximate byte limits; timers use monotonic `performance.now()` with re-arm
 *   guards and `.unref()` cleanup.
 */

import { performance } from "node:perf_hooks";

import {
  DEFAULT_WATCH_MAX_BUFFERED_BYTES,
  DEFAULT_WATCH_MAX_BUFFERED_FRAMES,
  type SlotWatchEvent,
  type WatchEvent,
} from "@anywhere-labs/aap";

export const DEFAULT_HUB_STREAM_THROTTLE_MS = 50;

export type CoalesceDirective =
  | { kind: "throttle"; key: string }
  | { kind: "barrier"; replaceKey?: string }
  | { kind: "supersede" }
  | { kind: "passthrough" };

function estimatePayloadBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case "string":
      return value.length * 2;
    case "number":
    case "boolean":
      return 8;
    case "bigint":
      return 16;
    case "object": {
      if (depth >= 24) return 64;
      if (Array.isArray(value)) {
        let total = 16;
        for (let i = 0; i < value.length; i++) {
          total += estimatePayloadBytes(value[i], depth + 1);
        }
        return total;
      }
      if (ArrayBuffer.isView(value)) return value.byteLength;
      if (value instanceof ArrayBuffer) return value.byteLength;
      const obj = value as Record<string, unknown>;
      let total = 32;
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        total += key.length * 2 + estimatePayloadBytes(obj[key], depth + 1);
      }
      return total;
    }
    default:
      return 4;
  }
}

export function classifyWatchEvent(ev: WatchEvent): CoalesceDirective {
  switch (ev.type) {
    case "snapshot":
    case "session_deleted":
      return { kind: "supersede" };
    case "item_upsert": {
      const key = JSON.stringify(["item", ev.epoch, ev.turn_id, ev.item.id]);
      if (ev.item.type === "message" || ev.item.type === "thinking") {
        return { kind: "throttle", key };
      }
      if (ev.item.type === "tool" && ev.item.status === "in_progress") {
        return { kind: "throttle", key };
      }
      return { kind: "barrier", replaceKey: key };
    }
    case "turn_upsert":
    case "interactions_upsert":
      return { kind: "barrier" };
    case "session_upsert":
      return ev.session.status === "running" ? { kind: "passthrough" } : { kind: "barrier" };
    case "queued_upsert":
    case "load_upsert":
    case "slot_summary_upsert":
    case "slot_deleted":
      return { kind: "passthrough" };
  }
}

export function classifySlotWatchEvent(ev: SlotWatchEvent, seenInitialSnapshot: boolean): CoalesceDirective {
  switch (ev.type) {
    case "slot_deleted":
      return { kind: "supersede" };
    case "slot_snapshot":
      if (!seenInitialSnapshot) return { kind: "supersede" };
      if (ev.snapshot.kind === "log" && ev.snapshot.slot.status === "running") {
        return { kind: "throttle", key: "slot_snapshot" };
      }
      return { kind: "supersede" };
    case "item_upsert": {
      const key = JSON.stringify(["item", ev.epoch, ev.turn_id, ev.item.id]);
      if (ev.item.type === "message" || ev.item.type === "thinking") {
        return { kind: "throttle", key };
      }
      if (ev.item.type === "tool" && ev.item.status === "in_progress") {
        return { kind: "throttle", key };
      }
      return { kind: "barrier", replaceKey: key };
    }
    case "turn_upsert":
      return { kind: "barrier" };
    case "slot_summary_upsert":
      return ev.slot.status === "running" ? { kind: "passthrough" } : { kind: "barrier" };
  }
}

export interface StreamEventCoalescerOptions {
  /** Minimum interval between throttled streaming batches in ms (default `50`; `0` disables throttling). */
  throttleMs?: number;
  /** Max distinct coalesced entities buffered inside a single throttle window before flushing early. */
  maxBufferedFrames?: number;
  /** Max approximate payload bytes buffered inside a single throttle window before flushing early. */
  maxBufferedBytes?: number;
  /** Monotonic millisecond clock (defaults to `performance.now()`). */
  nowMs?: () => number;
}

export class StreamEventCoalescer<T> {
  private readonly throttleMs: number;
  private readonly maxBufferedFrames: number;
  private readonly maxBufferedBytes: number;
  private readonly nowMs: () => number;

  private readonly pending = new Map<string, { event: T; bytes: number }>();
  private pendingBytes = 0;
  private readonly ready: T[] = [];
  private cooldownUntil = 0;

  constructor(options: StreamEventCoalescerOptions = {}) {
    this.throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_HUB_STREAM_THROTTLE_MS);
    this.maxBufferedFrames = Math.max(1, options.maxBufferedFrames ?? DEFAULT_WATCH_MAX_BUFFERED_FRAMES);
    this.maxBufferedBytes = Math.max(1024, options.maxBufferedBytes ?? DEFAULT_WATCH_MAX_BUFFERED_BYTES);
    this.nowMs = options.nowMs ?? (() => performance.now());
  }

  get hasReady(): boolean {
    return this.ready.length > 0;
  }

  get hasPending(): boolean {
    return this.pending.size > 0;
  }

  push(event: T, directive: CoalesceDirective): void {
    if (this.throttleMs <= 0) {
      this.ready.push(event);
      return;
    }

    switch (directive.kind) {
      case "supersede": {
        this.pending.clear();
        this.pendingBytes = 0;
        this.cooldownUntil = 0;
        this.ready.push(event);
        return;
      }
      case "barrier": {
        if (directive.replaceKey !== undefined) {
          const prev = this.pending.get(directive.replaceKey);
          if (prev) {
            this.pending.delete(directive.replaceKey);
            this.pendingBytes = Math.max(0, this.pendingBytes - prev.bytes);
          }
        }
        this.drainPendingToReady();
        this.cooldownUntil = 0;
        this.ready.push(event);
        return;
      }
      case "passthrough": {
        this.ready.push(event);
        return;
      }
      case "throttle": {
        const now = this.nowMs();
        if (this.pending.size === 0 && now >= this.cooldownUntil) {
          this.cooldownUntil = now + this.throttleMs;
          this.ready.push(event);
          return;
        }
        const bytes = estimatePayloadBytes(event);
        const existing = this.pending.get(directive.key);
        if (existing) {
          this.pending.delete(directive.key);
          this.pendingBytes = Math.max(0, this.pendingBytes - existing.bytes);
        }
        this.pending.set(directive.key, { event, bytes });
        this.pendingBytes += bytes;

        if (this.pending.size >= this.maxBufferedFrames || this.pendingBytes >= this.maxBufferedBytes) {
          this.drainPendingToReady();
          this.cooldownUntil = now + this.throttleMs;
        }
        return;
      }
    }
  }

  /** Moves pending coalesced events to the ready queue if the cooldown window has elapsed. */
  flushDue(): boolean {
    if (this.pending.size === 0) return false;
    const now = this.nowMs();
    if (now < this.cooldownUntil) return false;
    this.drainPendingToReady();
    this.cooldownUntil = now + this.throttleMs;
    return true;
  }

  /** Flushes all pending coalesced events immediately (e.g. before stream EOF or error propagation). */
  flushAll(): void {
    if (this.pending.size === 0) return;
    this.drainPendingToReady();
    this.cooldownUntil = 0;
  }

  /** Remaining milliseconds until pending coalesced events become due, or `null` when idle. */
  msUntilFlush(): number | null {
    if (this.pending.size === 0) return null;
    const remaining = this.cooldownUntil - this.nowMs();
    return remaining <= 0 ? 0 : Math.ceil(remaining);
  }

  shiftReady(): T | undefined {
    return this.ready.shift();
  }

  clear(): void {
    this.pending.clear();
    this.pendingBytes = 0;
    this.ready.length = 0;
    this.cooldownUntil = 0;
  }

  private drainPendingToReady(): void {
    for (const entry of this.pending.values()) {
      this.ready.push(entry.event);
    }
    this.pending.clear();
    this.pendingBytes = 0;
  }
}

/**
 * Pull-driven throttled & coalesced async stream wrapper for single-source streams (such as `watchSlot`).
 *
 * Preserves pull-driven backpressure: while suspended at `yield`, it never drains the child iterator in
 * a background loop. During an active throttle cooldown while the consumer is awaiting the next frame,
 * it pulls and coalesces rapid streaming chunks until the window elapses or a barrier arrives.
 */
export async function* coalesceAsyncStream<T>(
  source: AsyncIterable<T>,
  options: StreamEventCoalescerOptions & {
    signal?: AbortSignal;
    classify: (event: T) => CoalesceDirective;
    isTerminal?: (event: T) => boolean;
  },
): AsyncGenerator<T, void, void> {
  const signal = options.signal;
  if (signal?.aborted) return;

  const coalescer = new StreamEventCoalescer<T>(options);
  const iter = source[Symbol.asyncIterator]();
  const state: {
    inFlight: boolean;
    done: boolean;
    result: { kind: "value"; res: IteratorResult<T> } | { kind: "error"; err: unknown } | null;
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
    notifyLoop();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const ensureNext = () => {
    if (state.inFlight || state.result !== null || state.done || signal?.aborted) return;
    state.inFlight = true;
    iter.next().then(
      (res) => {
        state.inFlight = false;
        state.result = { kind: "value", res };
        notifyLoop();
      },
      (err) => {
        state.inFlight = false;
        state.result = { kind: "error", err };
        notifyLoop();
      },
    );
  };

  try {
    while (!signal?.aborted) {
      coalescer.flushDue();
      const out = coalescer.shiftReady();
      if (out !== undefined) {
        if (!coalescer.hasPending) clearFlushTimer();
        yield out;
        if (options.isTerminal?.(out)) return;
        continue;
      }

      if (state.result !== null) {
        const settled = state.result;
        state.result = null;
        if (settled.kind === "error") {
          if (signal?.aborted) return;
          clearFlushTimer();
          coalescer.flushAll();
          let pendingEv = coalescer.shiftReady();
          while (pendingEv !== undefined) {
            yield pendingEv;
            pendingEv = coalescer.shiftReady();
          }
          throw settled.err;
        }
        if (settled.res.done) {
          state.done = true;
          clearFlushTimer();
          coalescer.flushAll();
          continue;
        }
        coalescer.push(settled.res.value, options.classify(settled.res.value));
        continue;
      }

      if (state.done) return;

      ensureNext();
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
        flushTimer.unref?.();
      } else {
        clearFlushTimer();
      }

      if (state.result !== null || coalescer.hasReady || signal?.aborted) {
        continue;
      }

      await new Promise<void>((resolve) => {
        wakeLoop = resolve;
      });
    }
  } finally {
    clearFlushTimer();
    coalescer.clear();
    signal?.removeEventListener("abort", onAbort);
    void iter.return?.().catch(() => undefined);
  }
}
