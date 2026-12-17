/**
 * Interactive PTY (`node-pty`) and pipe-fallback shell manager backed by `@xterm/headless` +
 * `@xterm/addon-serialize` for lossless reconnect snapshots, bounded scrollback logs, and
 * multi-viewer / single-controller streaming attachments (`aa.v3.Terminals`).
 *
 * Invariants:
 * - Single-controller generation lock: `mayDrive` rejects stale generations or non-controllers;
 *   attaching with `mode="control"` never steals control from an active or in-grace controller.
 * - Agent-owned terminals (`owner === "agent"`) always reject interactive user control (`agent_owned`).
 * - `resumeSeq` replays delta chunks when within the backlog window and falls back to a serialized
 *   screen snapshot + tail chunks otherwise.
 *
 * Gotchas:
 * - Unix PTY teardown must clean up process groups (`disposeAll` snapshots process trees to avoid
 *   orphaned children); `maxTerminals` and `maxBacklogBytes` bounds must hold even on spawn failure.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import serializeModule from "@xterm/addon-serialize";
import headlessModule from "@xterm/headless";

import { inheritedEnv } from "../../common/child-env.js";
import { findExecutable, resolveSpawnCommand } from "../../common/executable.js";
import { loginShell } from "../../common/login-shell.js";
import { resolveUserPath } from "../device/device-ops.js";

const HeadlessTerminalCtor =
  (headlessModule as unknown as { Terminal?: typeof headlessModule.Terminal }).Terminal ??
  headlessModule.Terminal;
const SerializeAddonCtor =
  (serializeModule as unknown as { SerializeAddon?: typeof serializeModule.SerializeAddon })
    .SerializeAddon ?? serializeModule.SerializeAddon;

type HeadlessTerminalInstance = InstanceType<typeof HeadlessTerminalCtor>;
type SerializeAddonInstance = InstanceType<typeof SerializeAddonCtor>;

export type TerminalMode = "pty" | "pipe";
export type TerminalOwner = "user" | "agent";
export type AttachMode = "view" | "control";
export type RejectReason = "not_controller" | "stale_generation" | "agent_owned";
export type MouseTrackingMode = "none" | "x10" | "vt200" | "drag" | "any";
export type TerminalReadMode = "screen" | "delta";

export interface ReadTerminalOutputOptions {
  mode?: TerminalReadMode;
  afterSeq?: number;
  maxChars?: number;
  waitMs?: number;
  signal?: AbortSignal;
}

export interface ReadTerminalOutputResult {
  terminal_id: string;
  running: boolean;
  exit_code: number | null;
  signal: string | null;
  mode: TerminalReadMode;
  resumed: boolean;
  text: string;
  next_seq: number;
  truncated: boolean;
  cols: number;
  rows: number;
  cursor: TerminalCursor;
  alt_screen: boolean;
}

export interface WriteTerminalInputOptions {
  data: string;
  pressEnter?: boolean;
  waitMs?: number;
  maxChars?: number;
  signal?: AbortSignal;
}

export interface WriteTerminalInputResult {
  terminal_id: string;
  written_bytes: number;
  running: boolean;
  exit_code: number | null;
  signal: string | null;
  text: string;
  delta_text: string;
  next_seq: number;
  truncated: boolean;
}

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

/** Strip ANSI/OSC/CSI terminal escape sequences and normalize CRLF to LF for readable LLM output. */
export function stripAnsi(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

export interface TerminalCursor {
  x: number;
  y: number;
}

export interface TerminalModes {
  mouse_tracking: MouseTrackingMode;
  bracketed_paste: boolean;
  application_cursor_keys: boolean;
}

export interface TerminalInfo {
  id: string;
  title: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  created_at: string;
  running: boolean;
  exit_code: number | null;
  signal: string | null;
  exited_at: string | null;
  pid: number | null;
  mode: TerminalMode;
  owner: TerminalOwner;
  controller_id: string | null;
  controller_label: string | null;
  controller_connected: boolean;
  generation: number;
  viewers: number;
}

export type TerminalOutputEvent =
  | {
      type: "snapshot";
      seq: number;
      data: string;
      cols: number;
      rows: number;
      cursor: TerminalCursor;
      alt_screen: boolean;
      modes: TerminalModes;
    }
  | {
      type: "output";
      seq: number;
      data: string;
    }
  | {
      type: "control";
      generation: number;
      controller_id: string | null;
      controller_label: string | null;
      controller_connected: boolean;
      you: boolean;
      cols: number;
      rows: number;
    }
  | {
      type: "rejected";
      reason: RejectReason;
      generation: number;
    }
  | {
      type: "exit";
      exit_code: number | null;
      signal?: string | null;
    };

export interface CreateTerminalOptions {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
  args?: string[];
  baseEnv?: Record<string, string>;
  env?: Record<string, string>;
  title?: string;
  owner?: TerminalOwner;
  mode?: TerminalMode;
}

export interface AttachTerminalOptions {
  clientId?: string;
  label?: string;
  mode?: AttachMode;
  cols?: number;
  rows?: number;
  resumeSeq?: number;
  signal?: AbortSignal;
}

export interface ClaimControlOptions {
  cols?: number;
  rows?: number;
  keepSize?: boolean;
}

export interface TerminalAttachment extends AsyncIterableIterator<TerminalOutputEvent> {
  readonly terminalId: string;
  readonly clientId: string;
  readonly done: boolean;
  input(data: string, generation: number): Promise<boolean>;
  resize(cols: number, rows: number, generation: number): boolean;
  claim(options?: ClaimControlOptions): boolean;
  release(): boolean;
  close(): void;
}

export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): PtyProcess;
}

export interface TerminalManagerOptions {
  replayBytes?: number;
  scrollback?: number;
  maxTerminals?: number;
  killGraceMs?: number;
  maxSubscriberBacklogBytes?: number;
  controlGraceMs?: number;
  loadPty?: () => Promise<PtyModule | undefined>;
}

export type TerminalErrorCode =
  | "terminal_not_found"
  | "terminal_not_running"
  | "terminal_limit_reached"
  | "terminal_manager_closed"
  | "not_controller"
  | "agent_owned"
  | "invalid_argument"
  | "spawn_failed";

export class TerminalError extends Error {
  readonly code: TerminalErrorCode;
  readonly controllerId?: string | null;

  constructor(
    code: TerminalErrorCode,
    message: string,
    options?: { cause?: unknown; controllerId?: string | null },
  ) {
    super(`${code}: ${message}`, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "TerminalError";
    this.code = code;
    this.controllerId = options?.controllerId;
  }
}

const IS_WINDOWS = process.platform === "win32";
const DEFAULT_REPLAY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SCROLLBACK = 1000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_MAX_TERMINALS = 32;
const DEFAULT_KILL_GRACE_MS = 2000;
const DEFAULT_MAX_SUBSCRIBER_BACKLOG_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_CONTROL_GRACE_MS = 10_000; // 10 s
const EXIT_DRAIN_MS = 200;
const NODE_PTY_SPECIFIER = "@lydell/node-pty";

export async function loadNodePty(): Promise<PtyModule | undefined> {
  const specifier: string = NODE_PTY_SPECIFIER;
  try {
    const mod = (await import(specifier)) as Partial<PtyModule> & {
      default?: Partial<PtyModule>;
    };
    const spawnFn = mod.spawn ?? mod.default?.spawn;
    return typeof spawnFn === "function" ? { spawn: spawnFn } : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Shell process abstraction (node-pty or child_process pipe fallback)
// ---------------------------------------------------------------------------

interface ShellHandlers {
  onData(text: string): void;
  onExit(code: number | null, signal: string | null): void;
  onClosed(): void;
}

interface ShellProcess {
  readonly pid: number | undefined;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): void;
  endInput(): void;
  dispose(): void;
  kill(signal?: NodeJS.Signals): void;
}

function wrapChild(child: ChildProcess, handlers: ShellHandlers): ShellProcess {
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");

  child.stdout?.on("data", (chunk: Buffer) => {
    const text = stdoutDecoder.write(chunk);
    if (text.length > 0) handlers.onData(text);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = stderrDecoder.write(chunk);
    if (text.length > 0) handlers.onData(text);
  });
  child.stdout?.once("end", () => {
    const tail = stdoutDecoder.end();
    if (tail.length > 0) handlers.onData(tail);
  });
  child.stderr?.once("end", () => {
    const tail = stderrDecoder.end();
    if (tail.length > 0) handlers.onData(tail);
  });

  child.stdin?.on("error", () => undefined);
  child.on("error", () => undefined);
  child.once("exit", (code, signal) => handlers.onExit(code, signal));
  child.once("close", () => handlers.onClosed());

  return {
    get pid() {
      return child.pid;
    },
    write(data: string) {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) {
        return Promise.reject(
          new TerminalError("terminal_not_running", "the shell input stream is closed"),
        );
      }
      return new Promise<void>((resolve, reject) => {
        stdin.write(data, "utf8", (err) => {
          if (err) {
            reject(
              new TerminalError("terminal_not_running", `write failed: ${err.message}`, {
                cause: err,
              }),
            );
          } else {
            resolve();
          }
        });
      });
    },
    resize() {
      // Pipe mode has no kernel TTY dimensions.
    },
    endInput() {
      child.stdin?.end();
    },
    dispose() {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    },
    kill(signal) {
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    },
  };
}

function wrapPty(pty: PtyProcess, handlers: ShellHandlers): ShellProcess {
  let exited = false;
  pty.onData((data) => {
    if (data.length > 0) handlers.onData(data);
  });
  pty.onExit(({ exitCode, signal }) => {
    exited = true;
    if (signal) {
      handlers.onExit(null, signalName(signal));
    } else {
      handlers.onExit(exitCode, null);
    }
    handlers.onClosed();
  });

  return {
    get pid() {
      return pty.pid;
    },
    write(data: string) {
      if (exited) {
        return Promise.reject(new TerminalError("terminal_not_running", "the shell has exited"));
      }
      try {
        pty.write(data);
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(
          new TerminalError("terminal_not_running", `write failed: ${(err as Error).message}`, {
            cause: err,
          }),
        );
      }
    },
    resize(cols: number, rows: number) {
      if (exited) return;
      try {
        pty.resize(cols, rows);
      } catch {
        // PTY already closed
      }
    },
    endInput() {
      // PTYs receive hangup via group signal.
    },
    dispose() {
      const destroy = (pty as { destroy?: () => void }).destroy;
      if (typeof destroy === "function") {
        try {
          destroy.call(pty);
        } catch {
          // already closed
        }
      }
    },
    kill(signal) {
      if (exited) return;
      try {
        if (IS_WINDOWS) pty.kill();
        else pty.kill(signal);
      } catch {
        // already exited
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Circular chunk buffer (1 MiB cap) for resume_seq catch-up
// ---------------------------------------------------------------------------

interface OutputChunk {
  seq: number;
  data: string;
  byteLength: number;
}

class ChunkLog {
  private readonly cap: number;
  private readonly hardCap: number;
  private readonly chunks: OutputChunk[] = [];
  private head = 0;
  private totalBytes = 0;
  lastSeq = 0;

  constructor(cap: number) {
    this.cap = cap;
    // Hard ceiling protects against unbounded memory growth if xterm parsing lags behind high-throughput output.
    this.hardCap = Math.max(cap * 4, 8 * 1024 * 1024);
  }

  get firstSeq(): number {
    return this.chunks[this.head]?.seq ?? this.lastSeq + 1;
  }

  append(data: string): OutputChunk {
    const seq = ++this.lastSeq;
    const byteLength = Buffer.byteLength(data, "utf8");
    const chunk: OutputChunk = { seq, data, byteLength };
    this.chunks.push(chunk);
    this.totalBytes += byteLength;
    while (this.totalBytes > this.hardCap) {
      const oldest = this.chunks[this.head];
      if (!oldest || oldest.seq === this.lastSeq) break;
      this.totalBytes -= oldest.byteLength;
      this.head += 1;
    }
    if (this.head > 1024 && this.head * 2 > this.chunks.length) {
      this.chunks.splice(0, this.head);
      this.head = 0;
    }
    return chunk;
  }

  /** Drop oldest chunks over cap, never dropping chunks not yet parsed by xterm. */
  trim(parsedSeq: number): void {
    while (this.totalBytes > this.cap) {
      const oldest = this.chunks[this.head];
      if (!oldest || oldest.seq > parsedSeq || oldest.seq === this.lastSeq) break;
      this.totalBytes -= oldest.byteLength;
      this.head += 1;
    }
    if (this.head > 1024 && this.head * 2 > this.chunks.length) {
      this.chunks.splice(0, this.head);
      this.head = 0;
    }
  }

  after(seq: number): OutputChunk[] {
    const out: OutputChunk[] = [];
    for (let i = this.head; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i]!;
      if (chunk.seq > seq) {
        out.push(chunk);
      }
    }
    return out;
  }

  canResumeFrom(seq: number): boolean {
    return Number.isInteger(seq) && seq >= 0 && seq <= this.lastSeq && seq >= this.firstSeq - 1;
  }
}

// ---------------------------------------------------------------------------
// Per-subscriber bounded outbound stream (4 MiB cutoff)
// ---------------------------------------------------------------------------

function eventByteSize(event: TerminalOutputEvent): number {
  if (event.type === "output" || event.type === "snapshot") {
    return Buffer.byteLength(event.data, "utf8");
  }
  return 0;
}

class TerminalSubscription implements AsyncIterableIterator<TerminalOutputEvent> {
  readonly clientId: string;
  readonly label: string;
  private readonly queue: TerminalOutputEvent[] = [];
  private backlogBytes = 0;
  private finished = false;
  private waiter: ((result: IteratorResult<TerminalOutputEvent>) => void) | undefined;
  private readonly maxBacklogBytes: number;
  private readonly onDispose: (sub: TerminalSubscription) => void;
  private readonly signal: AbortSignal | undefined;
  private readonly onAbort = () => this.end();

  constructor(
    clientId: string,
    label: string,
    maxBacklogBytes: number,
    onDispose: (sub: TerminalSubscription) => void,
    signal?: AbortSignal,
  ) {
    this.clientId = clientId;
    this.label = label;
    this.maxBacklogBytes = maxBacklogBytes;
    this.onDispose = onDispose;
    this.signal = signal;
    signal?.addEventListener("abort", this.onAbort, { once: true });
  }

  get done(): boolean {
    return this.finished;
  }

  push(event: TerminalOutputEvent): void {
    if (this.finished) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve({ value: event, done: false });
      return;
    }
    const size = eventByteSize(event);
    if (size > 0) {
      this.backlogBytes += size;
      if (this.backlogBytes > this.maxBacklogBytes) {
        // Slow consumer cutoff: drop subscriber so memory stays bounded.
        this.queue.length = 0;
        this.backlogBytes = 0;
        this.end();
        return;
      }
    }
    this.queue.push(event);
  }

  end(): void {
    if (this.finished) return;
    this.finished = true;
    this.signal?.removeEventListener("abort", this.onAbort);
    this.onDispose(this);
    if (this.waiter && this.queue.length === 0) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve({ value: undefined, done: true });
    }
  }

  next(): Promise<IteratorResult<TerminalOutputEvent>> {
    const nextItem = this.queue.shift();
    if (nextItem !== undefined) {
      this.backlogBytes = Math.max(0, this.backlogBytes - eventByteSize(nextItem));
      return Promise.resolve({ value: nextItem, done: false });
    }
    if (this.finished) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  return(): Promise<IteratorResult<TerminalOutputEvent>> {
    this.queue.length = 0;
    this.backlogBytes = 0;
    this.end();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<TerminalOutputEvent> {
    return this;
  }
}

// ---------------------------------------------------------------------------
// Terminal state & TerminalManager
// ---------------------------------------------------------------------------

interface ControllerState {
  clientId: string;
  label: string;
  connected: boolean;
  since: string;
}

interface ManagedTerminal {
  id: string;
  title: string;
  customTitle: boolean;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  createdAt: string;
  running: boolean;
  exitCode: number | null;
  signal: string | null;
  exitedAt: string | null;
  pid: number | null;
  mode: TerminalMode;
  owner: TerminalOwner;
  proc: ShellProcess;
  log: ChunkLog;
  screen: HeadlessTerminalInstance;
  serializer: SerializeAddonInstance;
  parsedSeq: number;
  subscribers: Set<TerminalSubscription>;
  activityListeners: Set<() => void>;
  controller: ControllerState | null;
  controlStream: TerminalSubscription | undefined;
  generation: number;
  graceTimer: NodeJS.Timeout | undefined;
  drainTimer: NodeJS.Timeout | undefined;
  exited: boolean;
  finished: Promise<void>;
  resolveFinished: (() => void) | undefined;
  closing: boolean;
}

export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly replayBytes: number;
  private readonly scrollback: number;
  private readonly maxTerminals: number;
  private readonly killGraceMs: number;
  private readonly maxBacklogBytes: number;
  private readonly controlGraceMs: number;
  private readonly loadPty: () => Promise<PtyModule | undefined>;
  private ptyPromise: Promise<PtyModule | undefined> | undefined;
  private closed = false;
  private readonly onProcessExit = () => this.killAllSync();

  constructor(options: TerminalManagerOptions = {}) {
    this.replayBytes = options.replayBytes ?? DEFAULT_REPLAY_BYTES;
    this.scrollback = options.scrollback ?? DEFAULT_SCROLLBACK;
    this.maxTerminals = options.maxTerminals ?? DEFAULT_MAX_TERMINALS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxBacklogBytes =
      options.maxSubscriberBacklogBytes ?? DEFAULT_MAX_SUBSCRIBER_BACKLOG_BYTES;
    this.controlGraceMs = options.controlGraceMs ?? DEFAULT_CONTROL_GRACE_MS;
    this.loadPty = options.loadPty ?? loadNodePty;
    process.once("exit", this.onProcessExit);
  }

  async ptyAvailable(): Promise<boolean> {
    return (await this.getPtyModule()) !== undefined;
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((t) => this.toInfo(t));
  }

  get(id: string): TerminalInfo {
    return this.toInfo(this.requireTerminal(id));
  }

  async create(opts: CreateTerminalOptions = {}): Promise<TerminalInfo> {
    if (this.closed) {
      throw new TerminalError("terminal_manager_closed", "terminal manager is disposed");
    }
    this.pruneExited();
    if (this.terminals.size >= this.maxTerminals) {
      throw new TerminalError("terminal_limit_reached", `at most ${this.maxTerminals} terminals`);
    }

    const cols = validateDimension(opts.cols ?? DEFAULT_COLS, "cols");
    const rows = validateDimension(opts.rows ?? DEFAULT_ROWS, "rows");
    const cwd = resolveCwd(opts.cwd);
    const shell = opts.shell ?? defaultShell();
    if (typeof shell !== "string" || shell.length === 0 || shell.includes("\0")) {
      throw new TerminalError("invalid_argument", "shell must be a non-empty string");
    }
    const shellArgs = opts.args ?? (IS_WINDOWS ? [] : ["-i"]);
    const owner: TerminalOwner = opts.owner ?? "user";
    const requestedMode: TerminalMode = opts.mode ?? "pty";

    const baseEnv: Record<string, string> = opts.baseEnv ? { ...opts.baseEnv } : inheritedEnv();
    // Like SSH, a default terminal tells programs in it which login shell it is running.
    if (opts.shell === undefined && !IS_WINDOWS) baseEnv.SHELL = shell;
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (typeof v !== "string") {
          throw new TerminalError("invalid_argument", `env.${k} must be a string`);
        }
      }
    }

    const id = `term_${randomBytes(9).toString("base64url")}`;
    let terminal: ManagedTerminal | undefined;
    const pending: {
      chunks: string[];
      exit?: [number | null, string | null];
      closed: boolean;
    } = { chunks: [], closed: false };

    const handlers: ShellHandlers = {
      onData: (text) => {
        if (terminal) this.handleOutput(terminal, text);
        else pending.chunks.push(text);
      },
      onExit: (code, sig) => {
        if (terminal) this.handleExit(terminal, code, sig);
        else pending.exit = [code, sig];
      },
      onClosed: () => {
        if (terminal) this.handleClosed(terminal);
        else pending.closed = true;
      },
    };

    let mode: TerminalMode = requestedMode;
    let proc: ShellProcess | undefined;

    if (mode === "pty") {
      const pty = await this.getPtyModule();
      if (this.closed) {
        throw new TerminalError("terminal_manager_closed", "terminal manager is disposed");
      }
      this.pruneExited();
      if (this.terminals.size >= this.maxTerminals) {
        throw new TerminalError("terminal_limit_reached", `at most ${this.maxTerminals} terminals`);
      }
      if (pty) {
        const executable = resolveExecutable(shell, opts.env?.PATH ?? baseEnv.PATH);
        if (!executable) {
          throw new TerminalError(
            "spawn_failed",
            `could not start ${shell}: executable not found`,
          );
        }
        const env: Record<string, string> = {
          ...baseEnv,
          TERM: "xterm-256color",
          ...(opts.env ?? {}),
        };
        delete env.COLUMNS;
        delete env.LINES;
        try {
          const ptyCmd = IS_WINDOWS
            ? resolveSpawnCommand(executable, shellArgs, env, "win32", { windowsHidePreload: false })
            : null;
          const ptyFile = ptyCmd && !ptyCmd.windowsVerbatimArguments ? ptyCmd.file : ptyCmd ? ptyCmd.file : executable;
          const ptyArgs =
            ptyCmd && !ptyCmd.windowsVerbatimArguments
              ? ptyCmd.args
              : ptyCmd
                ? ["/d", "/s", "/c", executable, ...shellArgs]
                : shellArgs;
          proc = wrapPty(
            pty.spawn(ptyFile, ptyArgs, {
              name: env.TERM ?? "xterm-256color",
              cols,
              rows,
              cwd,
              env,
            }),
            handlers,
          );
        } catch {
          // Broken native prebuild or helper permission failure -> clean pipe fallback.
          proc = undefined;
        }
      }
      if (!proc) {
        mode = "pipe";
      }
    }

    if (!proc) {
      const env: Record<string, string> = {
        ...baseEnv,
        TERM: "dumb",
        COLUMNS: String(cols),
        LINES: String(rows),
        ...(opts.env ?? {}),
      };
      const resolvedShell = resolveExecutable(shell, env.PATH) ?? shell;
      const spawnCmd = resolveSpawnCommand(resolvedShell, shellArgs, env);
      const child = spawn(spawnCmd.file, spawnCmd.args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: !IS_WINDOWS,
        windowsHide: true,
        ...(spawnCmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off("error", onError);
          resolve();
        };
        const onError = (err: Error) => {
          child.off("spawn", onSpawn);
          reject(
            new TerminalError("spawn_failed", `could not start ${shell}: ${err.message}`, {
              cause: err,
            }),
          );
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
      proc = wrapChild(child, handlers);
    }

    // Re-check lifecycle & capacity after async spawn completes so concurrent create/dispose calls
    // never leak an untracked shell process or exceed maxTerminals.
    this.pruneExited();
    if (this.closed || this.terminals.size >= this.maxTerminals) {
      const closed = this.closed;
      if (IS_WINDOWS) {
        proc.endInput();
        killTreeWindows(proc);
      } else {
        signalGroup(proc, "SIGTERM");
        signalGroup(proc, "SIGKILL");
        proc.endInput();
      }
      proc.dispose();
      throw closed
        ? new TerminalError("terminal_manager_closed", "terminal manager is disposed")
        : new TerminalError("terminal_limit_reached", `at most ${this.maxTerminals} terminals`);
    }

    const screen = new HeadlessTerminalCtor({
      cols,
      rows,
      scrollback: this.scrollback,
      allowProposedApi: true,
      convertEol: mode === "pipe",
    });
    const serializer = new SerializeAddonCtor();
    screen.loadAddon(serializer);

    const customTitle = opts.title !== undefined && opts.title.trim().length > 0;
    const initialTitle = customTitle ? opts.title!.trim() : path.basename(shell) || shell;

    let resolveFinished: (() => void) | undefined;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    terminal = {
      id,
      title: initialTitle,
      customTitle,
      cwd,
      shell,
      cols,
      rows,
      createdAt: new Date().toISOString(),
      running: true,
      exitCode: null,
      signal: null,
      exitedAt: null,
      pid: proc.pid ?? null,
      mode,
      owner,
      proc,
      log: new ChunkLog(this.replayBytes),
      screen,
      serializer,
      parsedSeq: 0,
      subscribers: new Set(),
      activityListeners: new Set(),
      controller: null,
      controlStream: undefined,
      generation: 0,
      graceTimer: undefined,
      drainTimer: undefined,
      exited: false,
      finished,
      resolveFinished,
      closing: false,
    };

    const termRef = terminal;
    screen.onTitleChange((nextTitle: string) => {
      if (!termRef.customTitle && nextTitle.trim().length > 0) {
        termRef.title = nextTitle.trim();
      }
    });

    this.terminals.set(id, termRef);

    for (const chunk of pending.chunks) {
      this.handleOutput(termRef, chunk);
    }
    if (pending.exit) {
      this.handleExit(termRef, pending.exit[0], pending.exit[1]);
    }
    if (pending.closed) {
      this.handleClosed(termRef);
    }

    return this.toInfo(termRef);
  }

  /** Direct write helper for in-process callers and tests. */
  async write(id: string, data: string): Promise<void> {
    const terminal = this.requireTerminal(id);
    if (!terminal.running) {
      throw new TerminalError("terminal_not_running", `terminal ${id} is not running`);
    }
    await terminal.proc.write(data);
  }

  /**
   * Read clean plain-text terminal output (headless rendered screen or seq-based delta),
   * optionally waiting briefly for new output or process exit.
   */
  async readOutput(
    id: string,
    opts: ReadTerminalOutputOptions = {},
  ): Promise<ReadTerminalOutputResult> {
    const terminal = this.requireTerminal(id);
    const mode: TerminalReadMode = opts.mode === "delta" ? "delta" : "screen";
    const maxChars = clampPositiveInt(opts.maxChars, 16_000, 512, 64_000);
    const waitMs = clampNonNegativeInt(opts.waitMs, 0, 0, 15_000);

    if (
      opts.afterSeq !== undefined &&
      (!Number.isInteger(opts.afterSeq) || opts.afterSeq < 0)
    ) {
      throw new TerminalError("invalid_argument", "after_seq must be a non-negative integer");
    }

    if (waitMs > 0 && terminal.running) {
      const targetSeq = opts.afterSeq ?? terminal.log.lastSeq;
      await this.waitForActivity(terminal, {
        afterSeq: targetSeq,
        waitMs,
        quietMs: 250,
        signal: opts.signal,
      });
    }

    await this.flushScreen(terminal);

    const active = terminal.screen.buffer.active;
    const nextSeq = terminal.log.lastSeq;
    let text = "";
    let truncated = false;
    let resumed = mode === "screen";

    if (mode === "delta") {
      const since = opts.afterSeq ?? 0;
      if (terminal.log.canResumeFrom(since)) {
        resumed = true;
        const joined = terminal.log
          .after(since)
          .map((c) => c.data)
          .join("");
        const clean = stripAnsi(joined);
        if (clean.length > maxChars) {
          text = clean.slice(clean.length - maxChars);
          truncated = true;
        } else {
          text = clean;
        }
      } else {
        resumed = false;
        const rendered = this.extractPlainScreenText(terminal, maxChars);
        text = rendered.text;
        truncated = rendered.truncated;
      }
    } else {
      const rendered = this.extractPlainScreenText(terminal, maxChars);
      text = rendered.text;
      truncated = rendered.truncated;
    }

    return {
      terminal_id: terminal.id,
      running: terminal.running,
      exit_code: terminal.exitCode,
      signal: terminal.signal,
      mode,
      resumed,
      text,
      next_seq: nextSeq,
      truncated,
      cols: terminal.screen.cols,
      rows: terminal.screen.rows,
      cursor: { x: active.cursorX, y: active.cursorY },
      alt_screen: active.type === "alternate",
    };
  }

  /**
   * Send keystrokes or command text to a persistent terminal and optionally wait briefly
   * for output to settle, returning both the updated plain-text screen and delta output.
   */
  async writeInput(
    id: string,
    opts: WriteTerminalInputOptions,
  ): Promise<WriteTerminalInputResult> {
    const terminal = this.requireTerminal(id);
    if (!terminal.running) {
      throw new TerminalError("terminal_not_running", `terminal ${id} is not running`);
    }
    if (typeof opts.data !== "string") {
      throw new TerminalError("invalid_argument", "data must be a string");
    }

    const maxChars = clampPositiveInt(opts.maxChars, 16_000, 512, 64_000);
    const waitMs = clampNonNegativeInt(opts.waitMs, 600, 0, 15_000);
    const payload =
      opts.pressEnter && !opts.data.endsWith("\r")
        ? `${opts.data}\r`
        : opts.data;

    const beforeSeq = terminal.log.lastSeq;
    if (payload.length > 0) {
      await terminal.proc.write(payload);
    }

    if (waitMs > 0 && terminal.running) {
      await this.waitForActivity(terminal, {
        afterSeq: beforeSeq,
        waitMs,
        quietMs: 250,
        signal: opts.signal,
      });
    }

    await this.flushScreen(terminal);

    const rendered = this.extractPlainScreenText(terminal, maxChars);
    const rawDelta = terminal.log.canResumeFrom(beforeSeq)
      ? terminal.log
          .after(beforeSeq)
          .map((c) => c.data)
          .join("")
      : "";
    let deltaText = stripAnsi(rawDelta);
    let truncated = rendered.truncated;
    if (deltaText.length > maxChars) {
      deltaText = deltaText.slice(deltaText.length - maxChars);
      truncated = true;
    }

    return {
      terminal_id: terminal.id,
      written_bytes: Buffer.byteLength(payload, "utf8"),
      running: terminal.running,
      exit_code: terminal.exitCode,
      signal: terminal.signal,
      text: rendered.text,
      delta_text: deltaText,
      next_seq: terminal.log.lastSeq,
      truncated,
    };
  }

  private flushScreen(terminal: ManagedTerminal): Promise<void> {
    return new Promise<void>((resolve) => {
      try {
        terminal.screen.write("", () => resolve());
      } catch {
        resolve();
      }
    });
  }

  private extractPlainScreenText(
    terminal: ManagedTerminal,
    maxChars: number,
  ): { text: string; truncated: boolean } {
    const buf = terminal.screen.buffer.active;
    const logicalLines: string[] = [];
    for (let i = 0; i < buf.length; i += 1) {
      const line = buf.getLine(i);
      if (!line) continue;
      const chunk = line.translateToString(true);
      if (line.isWrapped && logicalLines.length > 0) {
        logicalLines[logicalLines.length - 1] += chunk;
      } else {
        logicalLines.push(chunk);
      }
    }
    while (logicalLines.length > 0 && logicalLines[logicalLines.length - 1] === "") {
      logicalLines.pop();
    }
    const joined = logicalLines.join("\n");
    if (joined.length > maxChars) {
      return {
        text: joined.slice(joined.length - maxChars),
        truncated: true,
      };
    }
    return { text: joined, truncated: false };
  }

  private waitForActivity(
    terminal: ManagedTerminal,
    opts: { afterSeq: number; waitMs: number; quietMs: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!terminal.running || opts.waitMs <= 0 || opts.signal?.aborted) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      const hardDeadline = performance.now() + opts.waitMs;
      let sawOutput = terminal.log.lastSeq > opts.afterSeq;
      let hardTimer: NodeJS.Timeout | undefined;
      let quietTimer: NodeJS.Timeout | undefined;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        if (hardTimer) clearTimeout(hardTimer);
        if (quietTimer) clearTimeout(quietTimer);
        terminal.activityListeners.delete(onActivity);
        opts.signal?.removeEventListener("abort", finish);
        resolve();
      };

      const scheduleHard = () => {
        if (done) return;
        const remaining = hardDeadline - performance.now();
        if (remaining <= 0) {
          finish();
          return;
        }
        hardTimer = setTimeout(scheduleHard, Math.ceil(remaining));
        hardTimer.unref?.();
      };

      const armQuiet = () => {
        if (done) return;
        if (quietTimer) clearTimeout(quietTimer);
        const quietDeadline = Math.min(hardDeadline, performance.now() + opts.quietMs);
        const scheduleQuiet = () => {
          if (done) return;
          const remaining = quietDeadline - performance.now();
          if (remaining <= 0) {
            finish();
            return;
          }
          quietTimer = setTimeout(scheduleQuiet, Math.ceil(remaining));
          quietTimer.unref?.();
        };
        scheduleQuiet();
      };

      const onActivity = () => {
        if (done) return;
        if (!terminal.running) {
          finish();
          return;
        }
        if (terminal.log.lastSeq > opts.afterSeq) {
          sawOutput = true;
          armQuiet();
        }
      };

      terminal.activityListeners.add(onActivity);
      opts.signal?.addEventListener("abort", finish, { once: true });
      scheduleHard();
      if (sawOutput) {
        armQuiet();
      }
    });
  }

  /** Unary resize: checks caller identity against active controller (including grace window). */
  resize(id: string, cols: number, rows: number, by?: { clientId: string }): TerminalInfo {
    const terminal = this.requireTerminal(id);
    validateDimension(cols, "cols");
    validateDimension(rows, "rows");

    if (by) {
      if (terminal.owner === "agent") {
        throw new TerminalError("agent_owned", `terminal ${id} is agent-owned and read-only`);
      }
      if (!terminal.controller || terminal.controller.clientId !== by.clientId) {
        throw new TerminalError(
          "not_controller",
          "only the current controller may resize this terminal",
          { controllerId: terminal.controller?.clientId ?? null },
        );
      }
    }

    this.applySize(terminal, cols, rows);
    return this.toInfo(terminal);
  }

  /**
   * Synchronously attaches a subscriber, emits either delta output (`resumeSeq`) or
   * serialized screen snapshot + unparsed tail chunks, then `control` frame.
   */
  attach(id: string, opts: AttachTerminalOptions = {}): TerminalAttachment {
    const terminal = this.requireTerminal(id);
    const clientId = opts.clientId ?? "local:default";
    const label = opts.label?.trim() || clientId;

    if (opts.cols !== undefined) validateDimension(opts.cols, "cols");
    if (opts.rows !== undefined) validateDimension(opts.rows, "rows");
    if (
      opts.resumeSeq !== undefined &&
      (!Number.isInteger(opts.resumeSeq) || opts.resumeSeq < 0)
    ) {
      throw new TerminalError("invalid_argument", "resume_seq must be a non-negative integer");
    }

    const sub = new TerminalSubscription(
      clientId,
      label,
      this.maxBacklogBytes,
      (s) => this.handleDetach(terminal, s),
      opts.signal,
    );
    const attachment = this.buildAttachment(terminal, sub);

    if (opts.signal?.aborted) {
      sub.end();
      return attachment;
    }

    const running = terminal.running;
    if (running) {
      terminal.subscribers.add(sub);
    }

    if (opts.resumeSeq !== undefined && terminal.log.canResumeFrom(opts.resumeSeq)) {
      for (const chunk of terminal.log.after(opts.resumeSeq)) {
        sub.push({ type: "output", seq: chunk.seq, data: chunk.data });
      }
    } else {
      sub.push(this.buildSnapshotEvent(terminal));
      for (const chunk of terminal.log.after(terminal.parsedSeq)) {
        sub.push({ type: "output", seq: chunk.seq, data: chunk.data });
      }
    }

    if (sub.done) {
      return attachment;
    }

    // mode="control" NEVER steals control from another active (or in-grace) client.
    const takesControl =
      running &&
      opts.mode === "control" &&
      terminal.owner !== "agent" &&
      (terminal.controller === null || terminal.controller.clientId === clientId);

    if (takesControl) {
      this.claimControl(terminal, sub, {
        cols: opts.cols,
        rows: opts.rows,
        keepSize: opts.cols === undefined && opts.rows === undefined,
      });
    } else {
      sub.push(this.buildControlEvent(terminal, sub));
      if (opts.mode === "control" && terminal.owner === "agent") {
        this.emitRejected(terminal, sub, "agent_owned");
      }
    }

    if (!running) {
      sub.push(this.buildExitEvent(terminal));
      sub.end();
    }

    return attachment;
  }

  async close(id: string): Promise<void> {
    const terminal = this.requireTerminal(id);
    await this.terminateTerminal(terminal);
    this.forgetTerminal(terminal);
  }

  /** Cleanly stops all running terminals, timers, grace timers, and headless emulators. */
  async disposeAll(): Promise<void> {
    this.closed = true;
    const all = [...this.terminals.values()];
    for (const t of all) {
      this.stopGraceTimer(t);
      this.stopDrainTimer(t);
    }
    const hasRunningUnix = !IS_WINDOWS && all.some((t) => t.running && !t.closing);
    const processTable = hasRunningUnix ? await snapshotProcessTableAsync() : null;
    await Promise.all(all.map((t) => this.terminateTerminal(t, processTable)));
    for (const t of [...this.terminals.values()]) {
      this.forgetTerminal(t);
    }
    process.off("exit", this.onProcessExit);
  }

  // -------------------------------------------------------------------------
  // Control & Attachment plumbing
  // -------------------------------------------------------------------------

  private buildAttachment(
    terminal: ManagedTerminal,
    sub: TerminalSubscription,
  ): TerminalAttachment {
    const manager = this;
    return Object.assign(sub, {
      terminalId: terminal.id,
      async input(data: string, generation: number): Promise<boolean> {
        if (!manager.mayDrive(terminal, sub, generation)) return false;
        try {
          await terminal.proc.write(data);
          return true;
        } catch {
          return false;
        }
      },
      resize(cols: number, rows: number, generation: number): boolean {
        validateDimension(cols, "cols");
        validateDimension(rows, "rows");
        if (!manager.mayDrive(terminal, sub, generation)) return false;
        manager.applySize(terminal, cols, rows);
        return true;
      },
      claim(options: ClaimControlOptions = {}): boolean {
        if (options.cols !== undefined) validateDimension(options.cols, "cols");
        if (options.rows !== undefined) validateDimension(options.rows, "rows");
        if (sub.done || !terminal.running) return false;
        if (terminal.owner === "agent") {
          manager.emitRejected(terminal, sub, "agent_owned");
          return false;
        }
        manager.claimControl(terminal, sub, options);
        return true;
      },
      release(): boolean {
        if (sub.done) return false;
        if (terminal.owner === "agent") {
          manager.emitRejected(terminal, sub, "agent_owned");
          return false;
        }
        if (terminal.controlStream !== sub) {
          manager.emitRejected(terminal, sub, "not_controller");
          return false;
        }
        manager.clearControl(terminal);
        return true;
      },
      close(): void {
        sub.end();
      },
    }) as TerminalSubscription & TerminalAttachment;
  }

  private mayDrive(
    terminal: ManagedTerminal,
    sub: TerminalSubscription,
    generation: number,
  ): boolean {
    if (sub.done) return false;
    if (terminal.owner === "agent") {
      this.emitRejected(terminal, sub, "agent_owned");
      return false;
    }
    if (generation !== terminal.generation) {
      this.emitRejected(terminal, sub, "stale_generation");
      return false;
    }
    if (terminal.controlStream !== sub) {
      this.emitRejected(terminal, sub, "not_controller");
      return false;
    }
    return terminal.running;
  }

  private emitRejected(
    terminal: ManagedTerminal,
    sub: TerminalSubscription,
    reason: RejectReason,
  ): void {
    sub.push({
      type: "rejected",
      reason,
      generation: terminal.generation,
    });
  }

  private claimControl(
    terminal: ManagedTerminal,
    sub: TerminalSubscription,
    options: ClaimControlOptions,
  ): void {
    this.stopGraceTimer(terminal);
    if (terminal.controlStream !== sub) {
      terminal.generation += 1;
      terminal.controlStream = sub;
      terminal.controller = {
        clientId: sub.clientId,
        label: sub.label,
        connected: true,
        since: new Date().toISOString(),
      };
    }
    const nextCols = options.keepSize ? terminal.cols : (options.cols ?? terminal.cols);
    const nextRows = options.keepSize ? terminal.rows : (options.rows ?? terminal.rows);
    if (nextCols !== terminal.cols || nextRows !== terminal.rows) {
      this.resizeProcess(terminal, nextCols, nextRows);
    }
    this.broadcastControl(terminal);
  }

  private clearControl(terminal: ManagedTerminal): void {
    this.stopGraceTimer(terminal);
    terminal.controller = null;
    terminal.controlStream = undefined;
    terminal.generation += 1;
    this.broadcastControl(terminal);
  }

  private handleDetach(terminal: ManagedTerminal, sub: TerminalSubscription): void {
    terminal.subscribers.delete(sub);
    if (terminal.controlStream !== sub) return;

    terminal.controlStream = undefined;
    if (!terminal.running || !terminal.controller) return;

    terminal.controller = { ...terminal.controller, connected: false };
    const graceDeadlineMs = Date.now() + this.controlGraceMs;
    const armGrace = () => {
      const remaining = graceDeadlineMs - Date.now();
      if (remaining <= 0) {
        terminal.graceTimer = undefined;
        if (terminal.controlStream === undefined && terminal.controller !== null) {
          this.clearControl(terminal);
        }
        return;
      }
      terminal.graceTimer = setTimeout(armGrace, Math.min(remaining, 30_000));
      terminal.graceTimer.unref();
    };
    armGrace();
    this.broadcastControl(terminal);
  }

  private stopGraceTimer(terminal: ManagedTerminal): void {
    if (terminal.graceTimer) {
      clearTimeout(terminal.graceTimer);
      terminal.graceTimer = undefined;
    }
  }

  private stopDrainTimer(terminal: ManagedTerminal): void {
    if (terminal.drainTimer) {
      clearTimeout(terminal.drainTimer);
      terminal.drainTimer = undefined;
    }
  }

  private applySize(terminal: ManagedTerminal, cols: number, rows: number): void {
    if (cols === terminal.cols && rows === terminal.rows) return;
    this.resizeProcess(terminal, cols, rows);
    this.broadcastControl(terminal);
  }

  private resizeProcess(terminal: ManagedTerminal, cols: number, rows: number): void {
    terminal.cols = cols;
    terminal.rows = rows;
    if (terminal.running) {
      terminal.proc.resize(cols, rows);
    }
    terminal.screen.resize(cols, rows);
  }

  private buildSnapshotEvent(terminal: ManagedTerminal): TerminalOutputEvent {
    const active = terminal.screen.buffer.active;
    const modes = terminal.screen.modes;
    const serialized = terminal.serializer.serialize({ scrollback: this.scrollback });
    return {
      type: "snapshot",
      seq: terminal.parsedSeq,
      data: serialized,
      cols: terminal.screen.cols,
      rows: terminal.screen.rows,
      cursor: {
        x: active.cursorX,
        y: active.cursorY,
      },
      alt_screen: active.type === "alternate",
      modes: {
        mouse_tracking: modes.mouseTrackingMode,
        bracketed_paste: modes.bracketedPasteMode,
        application_cursor_keys: modes.applicationCursorKeysMode,
      },
    };
  }

  private buildControlEvent(
    terminal: ManagedTerminal,
    sub: TerminalSubscription,
  ): TerminalOutputEvent {
    return {
      type: "control",
      generation: terminal.generation,
      controller_id: terminal.controller?.clientId ?? null,
      controller_label: terminal.controller?.label ?? null,
      controller_connected: terminal.controller?.connected ?? false,
      you: terminal.controlStream === sub,
      cols: terminal.cols,
      rows: terminal.rows,
    };
  }

  private buildExitEvent(terminal: ManagedTerminal): TerminalOutputEvent {
    return {
      type: "exit",
      exit_code: terminal.exitCode,
      ...(terminal.signal !== null ? { signal: terminal.signal } : {}),
    };
  }

  private broadcastControl(terminal: ManagedTerminal): void {
    for (const sub of terminal.subscribers) {
      sub.push(this.buildControlEvent(terminal, sub));
    }
  }

  // -------------------------------------------------------------------------
  // Output / Exit lifecycle
  // -------------------------------------------------------------------------

  private handleOutput(terminal: ManagedTerminal, text: string): void {
    const chunk = terminal.log.append(text);
    const seq = chunk.seq;
    terminal.screen.write(text, () => {
      if (seq > terminal.parsedSeq) {
        terminal.parsedSeq = seq;
      }
      terminal.log.trim(terminal.parsedSeq);
    });
    if (terminal.activityListeners.size > 0) {
      for (const listener of [...terminal.activityListeners]) {
        try {
          listener();
        } catch {
          // isolate waiter errors
        }
      }
    }
    if (terminal.subscribers.size === 0) return;
    const event: TerminalOutputEvent = {
      type: "output",
      seq,
      data: text,
    };
    for (const sub of [...terminal.subscribers]) {
      sub.push(event);
    }
  }

  private handleExit(
    terminal: ManagedTerminal,
    code: number | null,
    signal: string | null,
  ): void {
    terminal.running = false;
    terminal.exitCode = code;
    terminal.signal = signal;
    terminal.exitedAt = new Date().toISOString();
    this.stopGraceTimer(terminal);
    signalGroup(terminal.proc, "SIGHUP");
    terminal.exited = true;
    terminal.drainTimer = setTimeout(() => {
      terminal.drainTimer = undefined;
      this.finalizeTerminal(terminal);
    }, EXIT_DRAIN_MS);
    terminal.drainTimer.unref();
  }

  private handleClosed(terminal: ManagedTerminal): void {
    if (terminal.exited) {
      this.finalizeTerminal(terminal);
    }
  }

  private finalizeTerminal(terminal: ManagedTerminal): void {
    this.stopDrainTimer(terminal);
    const resolve = terminal.resolveFinished;
    if (!resolve) return;
    terminal.resolveFinished = undefined;
    terminal.proc.dispose();

    const exitEvt = this.buildExitEvent(terminal);
    const subs = [...terminal.subscribers];
    terminal.subscribers.clear();
    terminal.controlStream = undefined;
    if (terminal.controller) {
      terminal.controller = { ...terminal.controller, connected: false };
    }
    for (const sub of subs) {
      sub.push(exitEvt);
      sub.end();
    }
    if (terminal.activityListeners.size > 0) {
      for (const listener of [...terminal.activityListeners]) {
        try {
          listener();
        } catch {
          // isolate waiter errors
        }
      }
      terminal.activityListeners.clear();
    }
    resolve();
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private getPtyModule(): Promise<PtyModule | undefined> {
    this.ptyPromise ??= this.loadPty().then(
      (mod) => (mod && typeof mod.spawn === "function" ? mod : undefined),
      () => undefined,
    );
    return this.ptyPromise;
  }

  private toInfo(terminal: ManagedTerminal): TerminalInfo {
    return {
      id: terminal.id,
      title: terminal.title,
      cwd: terminal.cwd,
      shell: terminal.shell,
      cols: terminal.cols,
      rows: terminal.rows,
      created_at: terminal.createdAt,
      running: terminal.running,
      exit_code: terminal.exitCode,
      signal: terminal.signal,
      exited_at: terminal.exitedAt,
      pid: terminal.pid,
      mode: terminal.mode,
      owner: terminal.owner,
      controller_id: terminal.controller?.clientId ?? null,
      controller_label: terminal.controller?.label ?? null,
      controller_connected: terminal.controller?.connected ?? false,
      generation: terminal.generation,
      viewers: terminal.subscribers.size,
    };
  }

  private requireTerminal(id: string): ManagedTerminal {
    const terminal = this.terminals.get(id);
    if (!terminal) {
      throw new TerminalError("terminal_not_found", `no terminal ${id}`);
    }
    return terminal;
  }

  private forgetTerminal(terminal: ManagedTerminal): void {
    this.stopGraceTimer(terminal);
    this.stopDrainTimer(terminal);
    this.terminals.delete(terminal.id);
    try {
      terminal.screen.dispose();
    } catch {
      // ignore double dispose
    }
  }

  private async terminateTerminal(
    terminal: ManagedTerminal,
    precomputedProcessTable?: Map<number, DescendantEntry[]> | null,
  ): Promise<void> {
    if (terminal.running && !terminal.closing) {
      terminal.closing = true;
      const processTable =
        IS_WINDOWS
          ? null
          : precomputedProcessTable !== undefined
            ? precomputedProcessTable
            : await snapshotProcessTableAsync();
      const descendants =
        IS_WINDOWS || !processTable ? [] : collectDescendants(processTable, terminal.proc.pid);
      if (IS_WINDOWS) {
        terminal.proc.endInput();
        killTreeWindows(terminal.proc);
      } else {
        signalGroup(terminal.proc, "SIGHUP");
        signalGroup(terminal.proc, "SIGTERM");
        signalDescendants(descendants, "SIGHUP");
        signalDescendants(descendants, "SIGTERM");
        terminal.proc.endInput();
      }
      const killTimer = setTimeout(() => {
        if (terminal.running || !IS_WINDOWS) {
          signalGroup(terminal.proc, "SIGKILL");
          if (!IS_WINDOWS) signalDescendants(descendants, "SIGKILL");
        }
      }, this.killGraceMs);
      killTimer.unref();
      try {
        await terminal.finished;
      } finally {
        clearTimeout(killTimer);
      }
      signalGroup(terminal.proc, "SIGKILL");
      if (!IS_WINDOWS) signalDescendants(descendants, "SIGKILL");
    } else {
      await terminal.finished;
    }
  }

  private pruneExited(): void {
    if (this.terminals.size < this.maxTerminals) return;
    for (const terminal of [...this.terminals.values()]) {
      if (!terminal.running && terminal.subscribers.size === 0) {
        this.forgetTerminal(terminal);
        if (this.terminals.size < this.maxTerminals) return;
      }
    }
  }

  private killAllSync(): void {
    for (const terminal of this.terminals.values()) {
      this.stopGraceTimer(terminal);
      this.stopDrainTimer(terminal);
      if (!terminal.running) continue;
      if (IS_WINDOWS) killTreeWindows(terminal.proc, true);
      else signalGroup(terminal.proc, "SIGKILL");
    }
  }
}

function signalName(sigNum: number): string {
  for (const [name, value] of Object.entries(os.constants.signals)) {
    if (value === sigNum) return name;
  }
  return String(sigNum);
}

function defaultShell(): string {
  if (IS_WINDOWS) return process.env.ComSpec || "cmd.exe";
  return loginShell();
}

function resolveExecutable(command: string, pathEnv: string | undefined): string | undefined {
  return findExecutable([command], { pathEnv: pathEnv ?? "" });
}

function resolveCwd(input: string | undefined): string {
  if (input !== undefined && (typeof input !== "string" || input.includes("\0"))) {
    throw new TerminalError("invalid_argument", "cwd must be a string without NUL bytes");
  }
  const trimmed = input?.trim() ?? "";
  let cwd: string;
  if (trimmed === "") {
    cwd = os.homedir();
  } else {
    try {
      cwd = resolveUserPath(trimmed);
    } catch (err) {
      throw new TerminalError("invalid_argument", (err as Error).message, { cause: err });
    }
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new TerminalError("invalid_argument", `cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new TerminalError("invalid_argument", `cwd is not a directory: ${cwd}`);
  }
  return cwd;
}

function clampPositiveInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function clampNonNegativeInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function validateDimension(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw new TerminalError("invalid_argument", `${name} must be an integer between 1 and 1000`);
  }
  return value;
}

function signalGroup(proc: ShellProcess, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (pid === undefined) return;
  if (IS_WINDOWS) {
    proc.kill(signal);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH
  }
}

interface DescendantEntry {
  pid: number;
  pgid: number;
}

async function snapshotProcessTableAsync(): Promise<Map<number, DescendantEntry[]>> {
  const byParent = new Map<number, DescendantEntry[]>();
  if (IS_WINDOWS) return byParent;
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (!stdout) return byParent;
    for (const line of stdout.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/u);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const pgid = Number(parts[2]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
      const list = byParent.get(ppid);
      if (list) list.push({ pid, pgid });
      else byParent.set(ppid, [{ pid, pgid }]);
    }
  } catch {
    // ignore ps errors/timeouts
  }
  return byParent;
}

function collectDescendants(
  byParent: Map<number, DescendantEntry[]>,
  rootPid: number | undefined,
): DescendantEntry[] {
  if (rootPid === undefined || IS_WINDOWS) return [];
  const found: DescendantEntry[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const entry of byParent.get(current) ?? []) {
      if (seen.has(entry.pid)) continue;
      seen.add(entry.pid);
      found.push(entry);
      queue.push(entry.pid);
    }
  }
  return found;
}

function signalDescendants(entries: readonly DescendantEntry[], signal: NodeJS.Signals): void {
  const seenPgids = new Set<number>();
  for (const entry of entries) {
    if (entry.pgid === entry.pid && !seenPgids.has(entry.pgid)) {
      seenPgids.add(entry.pgid);
      try {
        process.kill(-entry.pgid, signal);
      } catch {
        // ESRCH
      }
    }
    try {
      process.kill(entry.pid, signal);
    } catch {
      // ESRCH
    }
  }
}

function killTreeWindows(proc: ShellProcess, sync = false): void {
  const pid = proc.pid;
  if (pid === undefined) return;
  const args = ["/pid", String(pid), "/T", "/F"];
  try {
    if (sync) spawnSync("taskkill", args, { windowsHide: true, stdio: "ignore" });
    else {
      const killer = spawn("taskkill", args, { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => proc.kill());
      killer.unref?.();
    }
  } catch {
    proc.kill();
  }
}
