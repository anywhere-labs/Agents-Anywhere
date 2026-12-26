import type { Context } from "cordis";
import type { AapHandler, SlotSummary, SlotsWatchEvent } from "@anywhere-labs/aap";

export const DEFAULT_PROGRESS_PUSH_THROTTLE_MS = 1_000;
const MAX_PROGRESS_DETAIL_CHARS = 120;
const BARE_FRACTION_RE = /^\d+\s*\/\s*\d+$/;

export interface ChecklistProgressSnapshot {
  todoDone: number;
  todoTotal: number;
  detail?: string;
}

function truncateDetail(raw: string, limit: number): string {
  const cleaned = raw.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, Math.max(1, limit - 1))}…`;
}

/**
 * Picks the primary active checklist slot for a session:
 * ignores stale/terminal slots (`ready` / `completed` / `failed` / `cancelled`, e.g. Turn 1's finished
 * checklist lingering when Turn 2 starts), preferring `id === "todos"` or the most recently updated active slot.
 */
export function selectPrimaryChecklistSlot(slots: Iterable<SlotSummary>): SlotSummary | null {
  let latest: SlotSummary | null = null;
  for (const slot of slots) {
    if (slot.kind !== "checklist") continue;
    if (slot.status !== "running" && slot.status !== "waiting_interaction") continue;
    if (slot.id === "todos") return slot;
    if (latest === null || slot.updated_at > latest.updated_at) {
      latest = slot;
    }
  }
  return latest;
}

/**
 * Extracts compact Todo progress counters and active step text from a `checklist` `SlotSummary`
 * using zero-RPC `ext` (`aap/checklist_done`, `aap/checklist_total`, `aap/checklist_active`) or
 * `summary` (`"done/total"`), matching `AAPChecklistLogic.readProgress` 1:1.
 */
export function extractChecklistProgress(slot: SlotSummary): ChecklistProgressSnapshot | null {
  if (slot.kind !== "checklist") return null;
  const ext = slot.ext ?? {};
  const rawDone = ext["aap/checklist_done"];
  const rawTotal = ext["aap/checklist_total"];
  const rawActive = ext["aap/checklist_active"];

  let done: number | undefined =
    typeof rawDone === "number" && Number.isFinite(rawDone) ? Math.floor(rawDone) : undefined;
  let total: number | undefined =
    typeof rawTotal === "number" && Number.isFinite(rawTotal) ? Math.floor(rawTotal) : undefined;

  const trimmedSummary = slot.summary?.trim() ?? "";
  if ((done === undefined || total === undefined) && trimmedSummary) {
    const slash = trimmedSummary.indexOf("/");
    if (slash > 0) {
      const left = Number(trimmedSummary.slice(0, slash).trim());
      const right = Number(trimmedSummary.slice(slash + 1).trim());
      if (Number.isInteger(left) && Number.isInteger(right) && left >= 0 && right >= 0 && left <= right) {
        done = left;
        total = right;
      }
    }
  }

  if (done === undefined || total === undefined || total <= 0 || done < 0) {
    return null;
  }
  const clampedDone = Math.min(done, total);

  let detail: string | undefined;
  if (typeof rawActive === "string" && rawActive.trim()) {
    detail = truncateDetail(rawActive, MAX_PROGRESS_DETAIL_CHARS);
  } else if (trimmedSummary && !BARE_FRACTION_RE.test(trimmedSummary)) {
    detail = truncateDetail(trimmedSummary, MAX_PROGRESS_DETAIL_CHARS);
  }

  return {
    todoDone: clampedDone,
    todoTotal: total,
    ...(detail ? { detail } : {}),
  };
}

function progressSignature(progress: ChecklistProgressSnapshot): string {
  return `${progress.todoDone}/${progress.todoTotal}:${progress.detail ?? ""}`;
}

interface TrackedSession {
  agentId: string;
  abort: AbortController;
  disposeEffect?: (() => void) | undefined;
  slots: Map<string, SlotSummary>;
  suppressInitialSnapshot: boolean;
  lastEmittedKey: string | null;
  lastEmittedAt: number | null;
  pending: ChecklistProgressSnapshot | null;
  timer: NodeJS.Timeout | null;
}

export interface SessionProgressWatcherOptions {
  /** Optional Cordis `Context`: binds every tracked session stream & timer as a Fiber effect. */
  cordis?: Context;
  /** Minimum interval (ms) between emitted checklist progress events per session (default `1000`; `0` disables throttling). */
  throttleMs?: number;
  now?: () => number;
  onProgress: (compositeSessionId: string, progress: ChecklistProgressSnapshot) => void;
  log?: (level: "debug" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

/**
 * Hub-internal watcher for active sessions' `checklist` slots.
 *
 * - Never counts as a client watcher (does not block idle sleep).
 * - Deduplicates unchanged `(todoDone, todoTotal, detail)` snapshots.
 * - Coalesces rapid checklist mutations with a leading + trailing throttle window so
 *   server-pushed iOS Live Activities stay up to date without spamming APNs.
 */
export class SessionProgressWatcher {
  private readonly cordis: Context | undefined;
  private readonly throttleMs: number;
  private readonly now: () => number;
  private readonly onProgress: (compositeSessionId: string, progress: ChecklistProgressSnapshot) => void;
  private readonly log?: (level: "debug" | "warn", message: string, fields?: Record<string, unknown>) => void;
  private readonly tracked = new Map<string, TrackedSession>();

  constructor(options: SessionProgressWatcherOptions) {
    this.cordis = options.cordis;
    this.throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_PROGRESS_PUSH_THROTTLE_MS);
    this.now = options.now ?? (() => Date.now());
    this.onProgress = options.onProgress;
    this.log = options.log;
  }

  track(
    compositeSessionId: string,
    agentId: string,
    childSessionId: string,
    handler: AapHandler,
    opts?: { suppressInitialSnapshot?: boolean },
  ): void {
    if (this.tracked.has(compositeSessionId)) return;
    const ac = new AbortController();
    const entry: TrackedSession = {
      agentId,
      abort: ac,
      slots: new Map(),
      suppressInitialSnapshot: Boolean(opts?.suppressInitialSnapshot),
      lastEmittedKey: null,
      lastEmittedAt: null,
      pending: null,
      timer: null,
    };
    this.tracked.set(compositeSessionId, entry);
    if (this.cordis && !this.cordis.fiber.isDisposed) {
      entry.disposeEffect = this.cordis.fiber.effect(() => {
        return () => {
          if (this.tracked.get(compositeSessionId) === entry) {
            this.tracked.delete(compositeSessionId);
          }
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = null;
          entry.pending = null;
          entry.abort.abort();
        };
      }, `progress-watcher(${compositeSessionId})`);
    }

    void (async () => {
      try {
        for await (const ev of handler.watchSlots(
          { session_id: childSessionId, kinds: ["checklist"] },
          { signal: ac.signal },
        )) {
          if (ac.signal.aborted || this.tracked.get(compositeSessionId) !== entry) return;
          this.handleSlotsEvent(compositeSessionId, entry, ev);
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          this.log?.("debug", "checklist progress watch ended", {
            agent_id: agentId,
            session_id: compositeSessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (this.tracked.get(compositeSessionId) === entry) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = null;
          this.tracked.delete(compositeSessionId);
          const detach = entry.disposeEffect;
          entry.disposeEffect = undefined;
          detach?.();
        }
      }
    })();
  }

  untrack(compositeSessionId: string): void {
    const entry = this.tracked.get(compositeSessionId);
    if (!entry) return;
    this.tracked.delete(compositeSessionId);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.pending = null;
    entry.abort.abort();
    const detach = entry.disposeEffect;
    entry.disposeEffect = undefined;
    detach?.();
  }

  untrackAgent(agentId: string): void {
    for (const [composite, entry] of [...this.tracked.entries()]) {
      if (entry.agentId === agentId) {
        this.untrack(composite);
      }
    }
  }

  dispose(): void {
    for (const composite of [...this.tracked.keys()]) {
      this.untrack(composite);
    }
  }

  private handleSlotsEvent(compositeSessionId: string, entry: TrackedSession, ev: SlotsWatchEvent): void {
    if (ev.type === "slots_snapshot") {
      entry.slots.clear();
      for (const slot of ev.slots) {
        if (slot.kind === "checklist") entry.slots.set(slot.id, slot);
      }
    } else if (ev.type === "slot_summary_upsert") {
      if (ev.slot.kind === "checklist") {
        entry.slots.set(ev.slot.id, ev.slot);
      }
    } else if (ev.type === "slot_deleted") {
      entry.slots.delete(ev.slot_id);
    }

    const primary = selectPrimaryChecklistSlot(entry.slots.values());
    if (!primary) return;
    const progress = extractChecklistProgress(primary);
    if (!progress) return;

    const sig = progressSignature(progress);
    if (ev.type === "slots_snapshot" && entry.suppressInitialSnapshot) {
      entry.lastEmittedKey = sig;
      entry.pending = null;
      return;
    }
    if (sig === entry.lastEmittedKey) {
      entry.pending = null;
      return;
    }

    const nowMs = this.now();
    const canEmitImmediately =
      this.throttleMs <= 0 ||
      entry.lastEmittedAt === null ||
      nowMs - entry.lastEmittedAt >= this.throttleMs;

    if (canEmitImmediately) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.pending = null;
      entry.lastEmittedKey = sig;
      entry.lastEmittedAt = nowMs;
      this.emitSafe(compositeSessionId, progress);
      return;
    }

    entry.pending = progress;
    if (!entry.timer) {
      this.armFlushTimer(compositeSessionId, entry);
    }
  }

  private armFlushTimer(compositeSessionId: string, entry: TrackedSession): void {
    const elapsed = this.now() - (entry.lastEmittedAt ?? 0);
    const delay = Math.max(1, this.throttleMs - elapsed);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.abort.signal.aborted || this.tracked.get(compositeSessionId) !== entry) return;
      const pending = entry.pending;
      if (!pending) return;

      // Re-verify against wall clock (monotonic setTimeout vs Date.now() skew guard).
      const actualNow = this.now();
      if (entry.lastEmittedAt !== null && actualNow - entry.lastEmittedAt < this.throttleMs) {
        this.armFlushTimer(compositeSessionId, entry);
        return;
      }

      const sig = progressSignature(pending);
      entry.pending = null;
      if (sig === entry.lastEmittedKey) return;
      entry.lastEmittedKey = sig;
      entry.lastEmittedAt = actualNow;
      this.emitSafe(compositeSessionId, pending);
    }, delay);
    entry.timer.unref?.();
  }

  private emitSafe(compositeSessionId: string, progress: ChecklistProgressSnapshot): void {
    try {
      this.onProgress(compositeSessionId, progress);
    } catch {
      // Progress notification hooks must never disrupt the session hub.
    }
  }
}
