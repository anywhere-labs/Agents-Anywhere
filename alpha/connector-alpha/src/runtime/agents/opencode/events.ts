/**
 * One long-lived SSE subscription per adapter: `GET /api/event?types=a&types=b`.
 *
 * Frames are plain `data: <json>` blocks separated by blank lines; comments (`: heartbeat`)
 * keep the stream alive. There is no `event:`/`id:`/`retry:` and no Last-Event-ID, so every
 * reconnect signals `onConnected()` (the adapter re-syncs via authoritative REST).
 */

import { OpenCodeHttpError, toAapError, type OpenCodeClient } from "./http-client.js";
import { isOcEvent, type OcEvent } from "./types.js";

/**
 * Subscription filter sent as repeated `types=` query params.
 * NOTE: `server.connected` is intentionally NOT listed — it is not part of the server's
 * `types` enum (2.6.7 rejects it with 400 InvalidRequestError). The server always emits
 * that frame first anyway, even with a `types` filter; `parse`/`onConnected` still handle it.
 */
export const OPENCODE_SSE_TYPES: readonly string[] = [
  "session.created",
  "session.deleted",
  "session.renamed",
  "session.archived",
  "session.unarchived",
  "session.moved",
  "session.metadata.updated",
  "session.permissions",
  "session.viewed",
  "session.usage.updated",
  "session.agent.selected",
  "session.model.selected",
  "session.forked",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.first-token",
  "session.step.streamed",
  "session.step.ended",
  "session.step.failed",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.input.delta",
  "session.tool.input.ended",
  "session.tool.called",
  "session.tool.durable",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.inbox.delivery.changed",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.retry.scheduled",
  "session.synthetic",
  "session.skill.activated",
  "session.shell.started",
  "session.shell.ended",
  "session.idle",
  "session.status",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "agent.updated",
  "model.updated",
  "location.shutdown",
];

export interface ParsedSseFrame {
  events: OcEvent[];
  comments: number;
  invalid: number;
}

/** Splits a streaming buffer into complete SSE frames (blank-line delimited) and a remainder. */
export function parseSseBuffer(input: string): { frames: string[]; rest: string } {
  const normalized = input.replace(/\r\n/gu, "\n");
  const parts = normalized.split("\n\n");
  const rest = parts.pop() ?? "";
  return { frames: parts.filter((frame) => frame.trim() !== ""), rest };
}

/**
 * Parses one SSE frame. Only `data:` lines produce events; `:` comment lines (heartbeats)
 * are counted; malformed JSON or non-event payloads are counted as invalid and discarded.
 */
export function parseSseFrame(frame: string): ParsedSseFrame {
  const result: ParsedSseFrame = { events: [], comments: 0, invalid: 0 };
  for (const rawLine of frame.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    if (line.trim() === "") continue;
    if (line.startsWith(":")) {
      result.comments += 1;
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (isOcEvent(parsed)) result.events.push(parsed);
      else result.invalid += 1;
    } catch {
      result.invalid += 1;
    }
  }
  return result;
}

export type StreamProbeVerdict = "ok" | "reauth" | "down";

export interface OpenCodeEventStreamOptions {
  client: OpenCodeClient;
  types?: readonly string[];
  onEvent: (ev: OcEvent) => void;
  onConnected: () => void;
  probe?: () => Promise<StreamProbeVerdict>;
  /** Called when `probe()` returns "reauth"; resolves true if a fresh service.json connection was applied. */
  reauth?: () => Promise<boolean>;
  onFatal?: (reason: string) => void;
  onLog?: (line: string) => void;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  idleTimeoutMs?: number;
  maxConsecutiveFailures?: number;
  downFatalMs?: number;
  random?: () => number;
  now?: () => number;
}

const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_MAX_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_FAILURES = 20;
const DEFAULT_DOWN_FATAL_MS = 45_000;

export class OpenCodeEventStream {
  private client: OpenCodeClient;
  private readonly types: readonly string[];
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly idleMs: number;
  private readonly maxFailures: number;
  private readonly downFatalMs: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly stopController = new AbortController();

  private started = false;
  private stopped = false;
  private fatalFired = false;
  private loopPromise: Promise<void> | undefined;
  private abort: AbortController | undefined;
  private failures = 0;
  private authFailures = 0;
  private downSince: number | undefined;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: OpenCodeEventStreamOptions) {
    this.client = opts.client;
    this.types = opts.types ?? OPENCODE_SSE_TYPES;
    this.baseMs = opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.maxMs = opts.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxFailures = opts.maxConsecutiveFailures ?? DEFAULT_MAX_FAILURES;
    this.downFatalMs = opts.downFatalMs ?? DEFAULT_DOWN_FATAL_MS;
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.loopPromise = this.loop();
  }

  rebind(client: OpenCodeClient): void {
    this.client = client;
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      this.clearIdleTimer();
      this.stopController.abort();
      await this.loopPromise?.catch(() => undefined);
      return;
    }
    this.stopped = true;
    this.clearIdleTimer();
    this.stopController.abort();
    this.abort?.abort();
    await this.loopPromise?.catch(() => undefined);
  }

  private log(line: string): void {
    this.opts.onLog?.(line);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdleTimer(controller: AbortController): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.stopped || controller.signal.aborted) return;
      this.log("event stream heartbeat timed out");
      controller.abort();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private fatal(reason: string): void {
    if (this.fatalFired) return;
    this.fatalFired = true;
    this.stopped = true;
    this.clearIdleTimer();
    this.opts.onLog?.(`fatal: ${reason}`);
    this.opts.onFatal?.(reason);
  }

  private sleepAbortable(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.stopped) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.stopController.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.stopController.signal.addEventListener("abort", finish, { once: true });
    });
  }

  private backoffDelay(): number {
    const exponent = Math.max(0, this.failures - 1);
    const raw = Math.min(this.maxMs, this.baseMs * 2 ** exponent);
    const factor = 0.8 + this.random() * 0.4;
    return Math.max(1, Math.round(raw * factor));
  }

  private async handleFailure(): Promise<boolean> {
    let verdict: StreamProbeVerdict = "ok";
    if (this.opts.probe) {
      try {
        verdict = await this.opts.probe();
      } catch {
        verdict = "down";
      }
    }
    if (this.stopped) return true;
    if (verdict === "reauth") {
      let rebound = false;
      if (this.opts.reauth) {
        try {
          rebound = await this.opts.reauth();
        } catch {
          rebound = false;
        }
      }
      if (rebound) {
        this.failures = 0;
        this.authFailures = 0;
        this.downSince = undefined;
        return false;
      }
      this.authFailures += 1;
      if (this.authFailures >= 2) {
        this.fatal("opencode service authentication was rejected");
        return true;
      }
    } else if (verdict === "down") {
      if (this.downSince === undefined) this.downSince = this.now();
      if (this.now() - this.downSince >= this.downFatalMs) {
        this.fatal("opencode service became unreachable");
        return true;
      }
    } else {
      this.downSince = undefined;
    }
    if (this.failures >= this.maxFailures) {
      this.fatal(`opencode event stream failed ${this.failures} times in a row`);
      return true;
    }
    return false;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const controller = new AbortController();
      this.abort = controller;
      try {
        // Arm before the request: a server may accept the connection but never send response
        // headers; without a handshake timer that fetch would hang forever (no reconnect/probe).
        this.armIdleTimer(controller);
        const res = await this.client.openEventStream(this.types, controller.signal);
        const reader = res.body?.getReader();
        if (!reader) throw new Error("OpenCode event stream has no body");
        this.armIdleTimer(controller);
        const decoder = new TextDecoder();
        let carry = "";
        while (!this.stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          this.armIdleTimer(controller);
          carry += decoder.decode(value, { stream: true });
          const { frames, rest } = parseSseBuffer(carry);
          carry = rest;
          for (const frame of frames) {
            if (this.stopped) break;
            this.armIdleTimer(controller);
            const parsed = parseSseFrame(frame);
            if (parsed.invalid > 0) this.log(`dropped ${parsed.invalid} invalid SSE payload(s)`);
            for (const ev of parsed.events) {
              if (ev.type === "server.connected") {
                this.failures = 0;
                this.authFailures = 0;
                this.downSince = undefined;
                this.opts.onConnected();
                this.opts.onEvent(ev);
              } else {
                this.opts.onEvent(ev);
              }
            }
          }
        }
      } catch (err) {
        if (this.stopped) break;
        const detail = err instanceof OpenCodeHttpError ? `${err.status} ${err.tag}` : toAapError(err).message;
        this.log(`event stream disconnected: ${detail}`);
      } finally {
        this.clearIdleTimer();
        this.abort = undefined;
      }
      if (this.stopped) break;
      this.failures += 1;
      const shouldStop = await this.handleFailure();
      if (shouldStop || this.stopped) break;
      await this.sleepAbortable(this.backoffDelay());
    }
  }
}
