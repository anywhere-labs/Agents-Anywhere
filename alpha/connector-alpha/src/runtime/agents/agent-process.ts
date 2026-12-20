/**
 * One agent process: `disabled` → `starting` → `running`, or `error` when it exits on its own. A process is a thin
 * shell around an AAP handler (an `AcpAgentAdapter` over the agent's stdio, or a native AAP child over NDJSON) that
 * the `MultiAgentAapHub` drives; everything about sessions lives in the handler and in memory with the process.
 *
 * There are only three operations: `start`, `stop` (keeps nothing of the process) and `restart`. Starting is
 * injectable (`AgentHandlerFactory`) so tests put an adapter over in-memory streams instead of a real child.
 */

import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";

import { AapError, connectStdio, type AapClient, type AapHandler, type Command, type Selection } from "@anywhere-labs/aap";
import { killChildProcessTree, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";
import { AgyAgentAdapter } from "@anywhere-labs/aap-adapter-agy";
import { ClaudeAgentAdapter } from "@anywhere-labs/aap-adapter-claude";
import { CodexAdapter } from "@anywhere-labs/aap-adapter-codex";
import { PiAgentAdapter } from "@anywhere-labs/aap-adapter-pi";

import { inheritedEnv } from "../../common/child-env.js";
import { findExecutable, type FindExecutableOptions } from "../../common/executable.js";
import {
  DEFAULT_PROXY_CONFIG,
  applyAgentProxyEnv,
  detectSystemProxy,
  type DetectedSystemProxy,
} from "../../common/network-proxy.js";
import type { LogStore } from "../../storage/log-store.js";
import type { AgentLaunchSpec } from "./agent-catalog.js";
import { resolveAgyPluginDirectory, resolveStandaloneNodeExecutable } from "./agy-native-manager.js";
import type { CodexBridgeManager } from "./codex-bridge-manager.js";
import {
  DshAgentAdapter,
  isUnknownAapMethodError,
  resolveDshStartupTimeoutMs,
  resolveEffectiveDshBridgeHome,
  waitForAbort,
} from "./dsh-bridge.js";
import { WorkBuddyAgentAdapter } from "./workbuddy/index.js";

export type AgentProcessStatus = "disabled" | "starting" | "running" | "error";

/** A started agent: the AAP handler to talk to and how to stop it / learn it is gone. */
export interface AgentHandle {
  handler: AapHandler;
  /** ACP version negotiated (acp agents only). */
  protocolVersion?: 1 | 2 | null;
  /** Optional live update when Antigravity's conversation save directory changes (no restart required). */
  setCreateAppDataDir?: (appDataDir: string) => void;
  close(): Promise<void>;
  /** The process died or its connection closed. Returns an unsubscribe. */
  onExit(cb: (reason: string) => void): () => void;
}

export interface InitialAgentCatalog {
  selections?: readonly Selection[];
  commands?: readonly Command[];
}

export interface AgentHandlerFactoryInput {
  spec: AgentLaunchSpec;
  title: string;
  defaultCwd: string;
  /** Previously cached selections/commands so generic ACP adapters avoid re-probing on restart. */
  initialCatalog?: InitialAgentCatalog;
  /** Optional override for DSH auto-start (set false during transient reload auto-reconnect). */
  dshAutoStart?: boolean;
  /** Lines of the child's stderr (the factory never logs env values). */
  onStderr: (line: string) => void;
  /** Aborted if the caller stops or times out startup while still connecting/launching. */
  signal?: AbortSignal;
}

export interface AgentHandlerFactory {
  (input: AgentHandlerFactoryInput): Promise<AgentHandle>;
  /** Optional per-spec startup timeout override when the caller did not pin an explicit timeout. */
  resolveStartupTimeoutMs?: (spec: AgentLaunchSpec, defaultMs: number) => Promise<number> | number;
}

/** Wraps an `AapClient` (native AAP child over stdio) as the `AapHandler` the hub expects. */
export function aapClientToHandler(c: AapClient): AapHandler {
  return {
    getAgents: (_p, ctx) => c.getAgents(ctx),
    watchAgents: (_p, ctx) => c.watchAgents(ctx),
    authenticate: (p, ctx) => c.authenticate(p, ctx),
    inspectContext: (p, ctx) => c.inspectContext(p, ctx),
    getSessions: (p, ctx) => c.getSessions(p, ctx),
    watchSessions: (p, ctx) => c.watchSessions(p, ctx),
    getSession: (p, ctx) => c.getSession(p.session_id, ctx),
    createSession: (p, ctx) => c.createSession(p, ctx),
    renameSession: (p, ctx) => c.renameSession(p.session_id, p.title, ctx),
    deleteSession: (p, ctx) => c.deleteSession(p.session_id, ctx),
    forkSession: (p, ctx) => c.forkSession(p, ctx),
    rewindSession: (p, ctx) => c.rewindSession(p, ctx),
    runSessionAction: (p, ctx) => c.runSessionAction(p, ctx),
    getSnapshot: (p, ctx) => c.getSnapshot(p, ctx),
    getTimeline: (p, ctx) => c.getTimeline(p, ctx),
    watchSession: (p, ctx) => c.watchSession(p, ctx),
    send: (p, ctx) => c.send(p, ctx),
    cancelQueued: (p, ctx) => c.cancelQueued(p.session_id, p.queue_id, ctx),
    promoteQueued: (p, ctx) => c.promoteQueued(p, ctx),
    interrupt: (p, ctx) => c.interrupt(p.session_id, p.slot_id, ctx),
    setSelections: (p, ctx) => c.setSelections(p.session_id, p.values, ctx),
    runCommand: (p, ctx) => c.runCommand(p, ctx),
    interact: (p, ctx) => c.interact(p, ctx),
    getCommands: async (p, ctx) => {
      try {
        return await c.getCommands(p.session_id, ctx);
      } catch (err) {
        if (!isUnknownAapMethodError(err)) throw err;
        const { session } = await c.getSession(p.session_id, ctx);
        return { commands: session.commands };
      }
    },
    getSlots: async (p, ctx) => {
      try {
        return await c.getSlots(p, ctx);
      } catch (err) {
        if (!isUnknownAapMethodError(err)) throw err;
        const snap = await c.getSnapshot({ session_id: p.session_id, max_turns: 1 }, ctx);
        const kindSet = p.kinds ? new Set(p.kinds) : null;
        return { slots: kindSet ? snap.slots.filter((s) => kindSet.has(s.kind)) : snap.slots };
      }
    },
    watchSlots: async function* (p, ctx) {
      try {
        for await (const ev of c.watchSlots(p, ctx)) {
          yield ev;
        }
      } catch (err) {
        if (!isUnknownAapMethodError(err)) throw err;
        const snap = await c.getSnapshot({ session_id: p.session_id, max_turns: 1 }, ctx);
        const kindSet = p.kinds ? new Set(p.kinds) : null;
        if (ctx.signal?.aborted) return;
        yield {
          type: "slots_snapshot",
          slots: kindSet ? snap.slots.filter((s) => kindSet.has(s.kind)) : snap.slots,
        };
        await waitForAbort(ctx.signal);
      }
    },
    getSlot: (p, ctx) => c.getSlot(p, ctx),
    watchSlot: (p, ctx) => c.watchSlot(p, ctx),
  };
}

const NO_SYSTEM_PROXY: DetectedSystemProxy = {
  httpUrl: null,
  httpsUrl: null,
  socksUrl: null,
  noProxy: null,
  source: "none",
};

function childEnv(spec: AgentLaunchSpec, systemProxy: DetectedSystemProxy = NO_SYSTEM_PROXY): NodeJS.ProcessEnv {
  return applyAgentProxyEnv(inheritedEnv(), spec.proxy ?? DEFAULT_PROXY_CONFIG, systemProxy, spec.env);
}

function createExitChannel() {
  const exitCallbacks = new Set<(reason: string) => void>();
  let exitReason: string | null = null;
  return {
    fire: (reason: string) => {
      if (exitReason !== null) return;
      exitReason = reason;
      for (const cb of [...exitCallbacks]) cb(reason);
    },
    onExit: (cb: (reason: string) => void) => {
      const reason = exitReason;
      if (reason !== null) queueMicrotask(() => cb(reason));
      else exitCallbacks.add(cb);
      return () => exitCallbacks.delete(cb);
    },
  };
}

const CLAUDE_INSTALL_FOLDERS = ["~/.local/bin"] as const;

function looksLikeExplicitExecutablePath(candidate: string): boolean {
  return candidate.includes("/") || candidate.includes("\\") || candidate.startsWith("~");
}

/**
 * Resolves the user-installed Claude Code CLI executable for `@anywhere-labs/aap-adapter-claude`.
 * Desktop installers intentionally exclude `@anthropic-ai/claude-agent-sdk`'s ~400 MiB/arch
 * bundled binaries, so Connector always prefers an explicit path or a discovered `claude` CLI on
 * `PATH` / `~/.local/bin` rather than falling back to a bundled SDK binary.
 */
export function resolveClaudeExecutableForSpec(
  spec: Pick<AgentLaunchSpec, "command" | "env">,
  env: NodeJS.ProcessEnv,
  options: {
    findExecutable?: (names: readonly string[], opts?: FindExecutableOptions) => string | undefined;
    platform?: NodeJS.Platform;
  } = {},
): string | undefined {
  const lookup = options.findExecutable ?? findExecutable;
  const lookupOpts: FindExecutableOptions = {
    folders: CLAUDE_INSTALL_FOLDERS,
    env,
    ...(options.platform ? { platform: options.platform } : {}),
  };

  const candidates = [spec.env.CLAUDE_CODE_EXECUTABLE?.trim(), spec.command?.trim()].filter(
    (value): value is string => Boolean(value),
  );
  if (candidates.length === 0) {
    return lookup(["claude"], lookupOpts);
  }
  for (const candidate of candidates) {
    if (looksLikeExplicitExecutablePath(candidate)) {
      return candidate;
    }
    const resolved = lookup([candidate], lookupOpts);
    if (resolved) return resolved;
  }
  return undefined;
}

/**
 * Antigravity defaults to ACP transport (`transport: "acp"`). Explicit persisted `configured`
 * (`"native"` | `"acp"`) takes precedence; otherwise setting `AA_AGY_TRANSPORT=native`
 * opts into the experimental Connect RPC backend while keeping ACP as the stable default.
 */
export function resolveAgyTransport(
  env: Record<string, string | undefined>,
  configured?: "acp" | "native" | null,
): "acp" | "native" {
  if (configured === "native" || configured === "acp") return configured;
  const raw = env.AA_AGY_TRANSPORT?.trim().toLowerCase();
  return raw === "native" ? "native" : "acp";
}

/** Production factory: `acp` → spawn + `AcpAgentAdapter`; `aap` → spawn + NDJSON stdio client. */
export function createDefaultAgentHandlerFactory(
  deps: {
    findExecutable?: (names: readonly string[], opts?: FindExecutableOptions) => string | undefined;
    detectSystemProxy?: () => Promise<DetectedSystemProxy>;
    forkParent?: (agentId: string, sessionId: string) => string | undefined;
    hasInteractionReceipt?: (agentId: string, sessionId: string, interactionId: string) => boolean;
    shouldAutoTitle?: (agentId: string, sessionId: string) => boolean;
    codexBridgeManager?: CodexBridgeManager;
  } = {},
): AgentHandlerFactory {
  const resolveSystemProxy = deps.detectSystemProxy ?? (() => detectSystemProxy({ forceRefresh: true }));
  const factory: AgentHandlerFactory = async ({ spec, title, defaultCwd, initialCatalog, dshAutoStart, onStderr, signal }) => {
    if (signal?.aborted) {
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    const proxyMode = (spec.proxy ?? DEFAULT_PROXY_CONFIG).mode;
    const systemProxy = proxyMode === "system" ? await resolveSystemProxy().catch(() => NO_SYSTEM_PROXY) : NO_SYSTEM_PROXY;
    if (signal?.aborted) {
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    const resolvedEnv = childEnv(spec, systemProxy);
    if (spec.native === "agy") {
      const exit = createExitChannel();
      const transport = resolveAgyTransport(resolvedEnv, spec.agyTransport);
      const standaloneNode = transport === "native" ? resolveStandaloneNodeExecutable(resolvedEnv) : null;
      const adapter = await AgyAgentAdapter.connect({
        agentId: spec.agentId,
        agentTitle: title,
        agyCommand: spec.command,
        acpArgs: spec.args,
        transport,
        ...(transport === "native"
          ? {
              native: {
                pluginDirectory: resolveAgyPluginDirectory(resolvedEnv),
                ...(standaloneNode ? { node: standaloneNode } : {}),
                idleMs: 60_000,
              },
            }
          : {}),
        defaultCwd,
        ...(spec.agyAppDataDir ? { createAppDataDir: spec.agyAppDataDir } : {}),
        env: resolvedEnv,
        onStderr,
        onExit: exit.fire,
      });
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: null,
        setCreateAppDataDir: (dir) => adapter.setCreateAppDataDir(dir),
        close: () => adapter.close(),
        onExit: exit.onExit,
      };
    }
    if (spec.native === "claude") {
      // Claude Code runs per session inside the SDK, so there is no long-lived child to watch: onExit never fires.
      const env = resolvedEnv;
      const claudeExecutable = resolveClaudeExecutableForSpec(spec, env, {
        ...(deps.findExecutable ? { findExecutable: deps.findExecutable } : {}),
      });
      if (!claudeExecutable) {
        throw new AapError(
          "not_found",
          "Claude Code CLI was not found on this device. Install Claude Code or configure its executable path in Agent settings.",
        );
      }
      const adapter = await ClaudeAgentAdapter.connect({
        agentId: spec.agentId,
        agentTitle: title,
        claudeExecutable,
        defaultCwd,
        env,
        onStderr,
      });
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: null,
        close: () => adapter.close(),
        onExit: () => () => undefined,
      };
    }
    if (spec.native === "codex") {
      const exit = createExitChannel();
      const codexExecutable =
        spec.env.CODEX_PATH ?? (spec.command && spec.command !== "codex" ? spec.command : undefined);
      let desktopOptions: { endpoint: () => ReturnType<CodexBridgeManager["readLiveEndpoint"]>; idleMs: number } | undefined;
      if (spec.codexDesktopBridge && deps.codexBridgeManager) {
        // Pure business toggle: only controls whether CodexAdapter attaches to the independently
        // installed persistent codex-bridge background service. Never starts/stops the service
        // or modifies ~/.codex/config.toml.
        const mgr = deps.codexBridgeManager;
        desktopOptions = { endpoint: () => mgr.readLiveEndpoint({ env: resolvedEnv }), idleMs: 60_000 };
      }
      const adapter = await CodexAdapter.connect({
        agentId: spec.agentId,
        agentTitle: title,
        forkParent: (sessionId) => deps.forkParent?.(spec.agentId, sessionId),
        hasInteractionReceipt: (sessionId, id) => deps.hasInteractionReceipt?.(spec.agentId, sessionId, id) ?? false,
        shouldAutoTitle: (sessionId) => deps.shouldAutoTitle?.(spec.agentId, sessionId) ?? false,
        ...(codexExecutable ? { codexExecutable } : {}),
        ...(spec.args.length > 0 ? { codexArgs: spec.args } : {}),
        ...(desktopOptions ? { desktop: desktopOptions } : {}),
        defaultCwd,
        env: resolvedEnv,
        onStderr,
        onExit: exit.fire,
      });
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: null,
        close: () => adapter.close(),
        onExit: exit.onExit,
      };
    }
    if (spec.native === "pi") {
      const exit = createExitChannel();
      const piExecutable =
        spec.env.PI_EXECUTABLE?.trim() ||
        (spec.command && spec.command !== "pi" ? spec.command : undefined) ||
        (deps.findExecutable ?? findExecutable)(["pi"], {
          folders: ["%PI_CODING_AGENT_DIR%/bin", "~/.pi/agent/bin"],
          env: resolvedEnv,
        }) ||
        "pi";
      const adapter = await PiAgentAdapter.connect({
        agentId: spec.agentId,
        agentTitle: title,
        piExecutable,
        ...(spec.args.length > 0 ? { piArgs: spec.args } : {}),
        defaultCwd,
        env: resolvedEnv,
        ...(initialCatalog ? { initialCatalog } : {}),
        shouldAutoTitle: (sessionId) => deps.shouldAutoTitle?.(spec.agentId, sessionId) ?? false,
        onStderr,
        onExit: exit.fire,
      });
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: null,
        close: () => adapter.close(),
        onExit: exit.onExit,
      };
    }
    if (spec.native === "dsh") {
      const exit = createExitChannel();
      const adapter = await DshAgentAdapter.connect({
        agentId: spec.agentId,
        agentTitle: title,
        command: spec.command,
        args: spec.args,
        defaultCwd,
        env: resolvedEnv,
        ...(dshAutoStart !== undefined ? { autoStart: dshAutoStart } : {}),
        ...(signal ? { signal } : {}),
        onStderr,
        onExit: exit.fire,
      });
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: null,
        close: () => adapter.close(),
        onExit: exit.onExit,
      };
    }
    if (spec.native === "workbuddy") {
      const exit = createExitChannel();
      const adapter = await WorkBuddyAgentAdapter.connect(
        {
          agentId: spec.agentId,
          agentTitle: title,
          command: spec.command,
          defaultCwd,
          env: resolvedEnv,
          onStderr,
          onExit: exit.fire,
        },
        signal,
      );
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: null,
        close: () => adapter.close(),
        onExit: exit.onExit,
      };
    }
    if (spec.protocol === "acp") {
      const rpc = AcpJsonRpcConnection.spawn(spec.command, spec.args, {
        cwd: defaultCwd,
        env: resolvedEnv,
        onStderr,
      });
      const onStartAbort = () => {
        void rpc.close().catch(() => undefined);
      };
      signal?.addEventListener("abort", onStartAbort, { once: true });
      let adapter: AcpAgentAdapter;
      try {
        adapter = await AcpAgentAdapter.connect(rpc, {
          agentId: spec.agentId,
          agentTitle: title,
          defaultCwd,
          preferredVersion: spec.acpPreferredVersion ?? "auto",
          strictHardGate: true,
          ...(initialCatalog ? { initialCatalog } : {}),
        });
      } catch (err) {
        await rpc.close().catch(() => undefined);
        throw err;
      } finally {
        signal?.removeEventListener("abort", onStartAbort);
      }
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: adapter.negotiatedProtocolVersion,
        close: () => adapter.close(),
        onExit: (cb) => rpc.onClose(() => cb("the agent process exited")),
      };
    }

    const env = resolvedEnv;
    const resolvedSpawn = resolveWindowsSpawnCommand(spec.command, spec.args, { env });
    const child: ChildProcess = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: defaultCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(resolvedSpawn.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    if (!child.stdin || !child.stdout || !child.stderr) {
      killChildProcessTree(child, { signal: "SIGTERM" });
      throw new AapError("internal", `could not open stdio of ${spec.command}`);
    }
    const stderrReader = readline.createInterface({ input: child.stderr });
    stderrReader.on("line", onStderr);
    const onSpawnAbort = () => {
      killChildProcessTree(child, { signal: "SIGTERM" });
    };
    signal?.addEventListener("abort", onSpawnAbort, { once: true });
    try {
      const spawned = new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", (err) => reject(err));
      });
      await spawned;
    } catch (err) {
      stderrReader.close();
      killChildProcessTree(child, { signal: "SIGTERM" });
      throw err;
    } finally {
      signal?.removeEventListener("abort", onSpawnAbort);
    }
    if (signal?.aborted) {
      stderrReader.close();
      killChildProcessTree(child, { signal: "SIGTERM" });
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    const client = connectStdio({ input: child.stdout, output: child.stdin });
    const exitCallbacks = new Set<(reason: string) => void>();
    let exited = false;
    child.once("exit", (code, exitSignal) => {
      exited = true;
      stderrReader.close();
      for (const cb of exitCallbacks) cb(`the agent process exited (${exitSignal ?? `code ${code ?? "?"}`})`);
    });
    return {
      handler: aapClientToHandler(client),
      protocolVersion: null,
      close: async () => {
        stderrReader.close();
        await client.close().catch(() => undefined);
        if (!exited) {
          killChildProcessTree(child, { signal: "SIGTERM" });
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              killChildProcessTree(child, { signal: "SIGKILL" });
              resolve();
            }, 3000);
            t.unref?.();
            child.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
      },
      onExit: (cb) => {
        if (exited) queueMicrotask(() => cb("the agent process exited"));
        else exitCallbacks.add(cb);
        return () => exitCallbacks.delete(cb);
      },
    };
  };
  factory.resolveStartupTimeoutMs = (spec, defaultMs) =>
    spec.native === "dsh"
      ? resolveDshStartupTimeoutMs(
          resolveEffectiveDshBridgeHome({ args: spec.args, env: childEnv(spec) }),
          defaultMs,
          spec.args,
        )
      : defaultMs;
  return factory;
}

export interface AgentProcessOptions {
  agentId: string;
  title: string;
  factory: AgentHandlerFactory;
  defaultCwd: string;
  logStore?: LogStore | undefined;
  /** `initialize` and friends must finish within this (default 60s). */
  startupTimeoutMs?: number;
}

export type AgentProcessListener = (process: AgentProcess, previous: AgentProcessStatus) => void;

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.slice(0, 500);
}

export class AgentProcess {
  readonly agentId: string;
  title: string;
  status: AgentProcessStatus = "disabled";
  lastError: string | null = null;
  /** Launch settings changed since the process started; applied by `restart`. */
  restartRequired = false;
  startedAt: number | null = null;
  protocolVersion: 1 | 2 | null = null;
  /** The launch fingerprint the running process was started with. */
  fingerprint: string | null = null;

  private handle: AgentHandle | null = null;
  private starting: Promise<void> | null = null;
  private startAbort: AbortController | null = null;
  private generation = 0;
  private offExit: (() => void) | null = null;
  private readonly listeners = new Set<AgentProcessListener>();
  private readonly factory: AgentHandlerFactory;
  private readonly defaultCwd: string;
  private readonly logStore: LogStore | undefined;
  private readonly startupTimeoutMs: number;
  private readonly explicitStartupTimeout: boolean;

  constructor(options: AgentProcessOptions) {
    this.explicitStartupTimeout = options.startupTimeoutMs !== undefined;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
    this.agentId = options.agentId;
    this.title = options.title;
    this.factory = options.factory;
    this.defaultCwd = options.defaultCwd;
    this.logStore = options.logStore;
  }

  get handler(): AapHandler | null {
    return this.status === "running" && this.handle ? this.handle.handler : null;
  }

  onChange(listener: AgentProcessListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setStatus(next: AgentProcessStatus): void {
    if (this.status === next) return;
    const previous = this.status;
    this.status = next;
    for (const l of [...this.listeners]) {
      try {
        l(this, previous);
      } catch {
        // a listener's trouble must not break the process
      }
    }
  }

  private log(level: "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void {
    this.logStore?.log(level, `agent.${this.agentId}`, message, fields);
  }

  /** Start (no-op while starting or running). Resolves once running; rejects with why it could not. */
  start(
    spec: AgentLaunchSpec,
    options?: { initialCatalog?: InitialAgentCatalog; dshAutoStart?: boolean },
  ): Promise<void> {
    if (this.status === "running") return Promise.resolve();
    if (this.starting) return this.starting;
    const generation = ++this.generation;
    this.lastError = null;
    this.setStatus("starting");
    this.log("info", "starting agent", {
      command: spec.command,
      args: spec.args,
      protocol: spec.protocol,
      // keys only: never the values
      env_keys: Object.keys(spec.env).sort(),
    });
    const run = (async () => {
      const startAbort = new AbortController();
      this.startAbort = startAbort;
      let handle: AgentHandle;
      let timedOut = false;
      try {
        const effectiveTimeoutMs =
          !this.explicitStartupTimeout && this.factory.resolveStartupTimeoutMs
            ? await this.factory.resolveStartupTimeoutMs(spec, this.startupTimeoutMs)
            : this.startupTimeoutMs;
        if (generation !== this.generation) {
          throw new AapError("cancelled", `agent ${this.agentId} was stopped while starting`);
        }
        const started = this.factory({
          spec,
          title: this.title,
          defaultCwd: this.defaultCwd,
          ...(options?.initialCatalog ? { initialCatalog: options.initialCatalog } : {}),
          ...(options?.dshAutoStart !== undefined ? { dshAutoStart: options.dshAutoStart } : {}),
          onStderr: (line) => this.log("info", line, { stream: "stderr" }),
          signal: startAbort.signal,
        });
        let timer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`${this.title} did not finish starting in ${Math.round(effectiveTimeoutMs / 1000)}s`));
            startAbort.abort();
          }, effectiveTimeoutMs);
          onAbort = () => {
            clearTimeout(timer);
            if (!timedOut) {
              reject(new AapError("cancelled", `agent ${this.agentId} was stopped while starting`));
            }
          };
          startAbort.signal.addEventListener("abort", onAbort, { once: true });
        });
        let won = false;
        try {
          handle = await Promise.race([started, timeout]);
          won = true;
        } finally {
          clearTimeout(timer);
          if (onAbort) startAbort.signal.removeEventListener("abort", onAbort);
          if (!won) {
            void started
              .then((late) => late.close().catch(() => undefined))
              .catch(() => undefined);
          }
        }
      } catch (err) {
        if (generation === this.generation || timedOut) {
          this.lastError = errorText(err);
          this.log("error", "agent failed to start", { error: this.lastError });
          this.setStatus("error");
        }
        throw err;
      } finally {
        if (this.startAbort === startAbort) this.startAbort = null;
      }
      if (generation !== this.generation) {
        // stopped (or restarted) while starting
        await handle.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${this.agentId} was stopped while starting`);
      }
      this.handle = handle;
      this.protocolVersion = handle.protocolVersion ?? null;
      this.fingerprint = spec.fingerprint;
      this.startedAt = Date.now();
      this.restartRequired = false;
      this.offExit = handle.onExit((reason) => {
        if (generation !== this.generation || this.handle !== handle) return;
        this.handle = null;
        this.offExit?.();
        this.offExit = null;
        this.lastError = reason;
        this.log("warn", "agent exited unexpectedly", { reason });
        this.setStatus("error");
      });
      this.log("info", "agent running", { protocol_version: this.protocolVersion });
      this.setStatus("running");
    })();
    this.starting = run.finally(() => {
      if (this.starting === tracked) this.starting = null;
    });
    const tracked = this.starting;
    return tracked;
  }

  /** Stop the process (user disable, restart, idle sleep, shutdown). It ends `disabled`. */
  async stop(): Promise<void> {
    this.generation++;
    this.startAbort?.abort();
    this.startAbort = null;
    const handle = this.handle;
    this.handle = null;
    this.offExit?.();
    this.offExit = null;
    const pending = this.starting;
    this.starting = null;
    this.startedAt = null;
    this.setStatus("disabled");
    if (handle) {
      let closeTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          handle.close(),
          new Promise<void>((resolve) => {
            closeTimer = setTimeout(() => {
              this.log("warn", "agent close timed out; continuing shutdown");
              resolve();
            }, 5_000);
            closeTimer.unref?.();
          }),
        ]);
      } catch (err) {
        this.log("warn", "agent did not close cleanly", { error: errorText(err) });
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
      this.log("info", "agent stopped");
    }
    if (pending) await pending.catch(() => undefined);
  }

  async restart(spec: AgentLaunchSpec): Promise<void> {
    await this.stop();
    await this.start(spec);
  }

  /** The agent cannot be started at all (no command, a CC Switch provider that is gone): no process, and this says why. */
  fail(message: string): void {
    this.generation++;
    this.lastError = message.slice(0, 500);
    this.log("error", "agent cannot be started", { error: this.lastError });
    this.setStatus("error");
  }

  markRestartRequired(): void {
    if (this.restartRequired) return;
    this.restartRequired = true;
    for (const l of [...this.listeners]) l(this, this.status);
  }

  /** Live-update Antigravity's conversation save directory on a running adapter without restarting. */
  setCreateAppDataDir(appDataDir: string): boolean {
    if (this.handle?.setCreateAppDataDir) {
      this.handle.setCreateAppDataDir(appDataDir);
      return true;
    }
    const handler = this.handle?.handler as { setCreateAppDataDir?: (dir: string) => void } | undefined;
    if (typeof handler?.setCreateAppDataDir === "function") {
      handler.setCreateAppDataDir(appDataDir);
      return true;
    }
    return false;
  }
}
