/**
 * `AgentDriverRegistryService`: Cordis v4 service (`"agentDrivers"`) managing
 * pluggable Agent backend drivers.
 *
 * Any plugin can call `ctx.agentDrivers.register(driver)` — Cordis caller
 * tracking automatically removes the driver when that plugin's Fiber disposes.
 */

import { Context, Service, type Component, type Disposable } from "cordis";
import { AapError, type AapClient, type AapHandler } from "@anywhere-labs/aap";

import { inheritedEnv } from "../../../common/child-env.js";
import { findExecutable, type FindExecutableOptions } from "../../../common/executable.js";
import {
  DEFAULT_PROXY_CONFIG,
  applyAgentProxyEnv,
  detectSystemProxy,
  type DetectedSystemProxy,
} from "../../../common/network-proxy.js";
import type { AgentLaunchSpec } from "../agent-catalog.js";
import { isUnknownAapMethodError, waitForAbort } from "../dsh-bridge.js";
import { managedToolsCatalogFolders } from "../managed-npm.js";
import type { AgentDriver, AgentHandlerFactory } from "./types.js";

const NO_SYSTEM_PROXY: DetectedSystemProxy = {
  httpUrl: null,
  httpsUrl: null,
  socksUrl: null,
  noProxy: null,
  source: "none",
};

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
  spec: { readonly command?: string | null; readonly env: NodeJS.ProcessEnv },
  env: NodeJS.ProcessEnv,
  options: {
    findExecutable?: (names: readonly string[], opts?: FindExecutableOptions) => string | undefined;
    platform?: NodeJS.Platform;
  } = {},
): string | undefined {
  const lookup = options.findExecutable ?? findExecutable;
  const lookupOpts: FindExecutableOptions = {
    folders: [...CLAUDE_INSTALL_FOLDERS, ...managedToolsCatalogFolders(env)],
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

const CLAUDE_ENTRYPOINT = "agents-anywhere";

/**
 * Names Agents Anywhere as the origin Claude Code records in each transcript (`entrypoint`).
 *
 * Left unset, the Agent SDK records `sdk-ts`, and the terminal's `/resume` picker hides every `sdk-*` session, so
 * conversations started here could only be reopened by id. An inherited value describes whatever launched the
 * Connector (for example a Claude Code terminal), so only one configured on the agent itself takes precedence.
 */
export function withClaudeEntrypoint(spec: Pick<AgentLaunchSpec, "env">, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, CLAUDE_CODE_ENTRYPOINT: spec.env.CLAUDE_CODE_ENTRYPOINT?.trim() || CLAUDE_ENTRYPOINT };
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

/**
 * Antigravity Desktop Sidecar integration defaults to off (`false`) independently of whether the
 * experimental native AAP transport is enabled. Explicit persisted `configured` (`true` | `false`)
 * takes precedence; otherwise `AA_AGY_DESKTOP_INTEGRATION` can opt in via env.
 */
export function resolveAgyDesktopIntegration(
  env: Record<string, string | undefined>,
  configured?: boolean | null,
): boolean {
  if (configured === true || configured === false) return configured;
  const raw = env.AA_AGY_DESKTOP_INTEGRATION?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return false;
}

export function buildAgentChildEnv(
  spec: AgentLaunchSpec,
  systemProxy: DetectedSystemProxy = NO_SYSTEM_PROXY,
): NodeJS.ProcessEnv {
  return applyAgentProxyEnv(inheritedEnv(), spec.proxy ?? DEFAULT_PROXY_CONFIG, systemProxy, spec.env);
}

export function createExitChannel() {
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

interface RegisteredDriver {
  readonly driver: AgentDriver;
  readonly priority: number;
  readonly order: number;
}

export interface AgentDriverRegistryConfig {
  readonly detectSystemProxy?: () => Promise<DetectedSystemProxy>;
}

export class AgentDriverRegistryService extends Service {
  static readonly name = "agentDrivers";

  private readonly entries = new Set<RegisteredDriver>();
  private readonly detectSystemProxyFn: () => Promise<DetectedSystemProxy>;
  private nextOrder = 0;

  constructor(ctx: Context, config: AgentDriverRegistryConfig = {}) {
    super(ctx, "agentDrivers");
    this.detectSystemProxyFn =
      config.detectSystemProxy ?? (() => detectSystemProxy({ forceRefresh: true }));
  }

  /**
   * Register an `AgentDriver` bound to the calling plugin's Cordis `Fiber`.
   * Disposing the calling Fiber unregisters the driver automatically.
   */
  register(driver: AgentDriver): Disposable {
    const entry: RegisteredDriver = {
      driver,
      priority: driver.priority ?? 50,
      order: ++this.nextOrder,
    };
    return this.ctx.effect(() => {
      this.entries.add(entry);
      return () => {
        this.entries.delete(entry);
      };
    }, `agentDrivers.register(${driver.id})`);
  }

  /** Return all currently registered drivers ordered by priority (highest first, newest tie-breaker). */
  list(): AgentDriver[] {
    return [...this.entries]
      .sort((a, b) => b.priority - a.priority || b.order - a.order)
      .map((e) => e.driver);
  }

  /** Resolve the highest-priority driver matching `spec`. */
  resolve(spec: AgentLaunchSpec): AgentDriver | undefined {
    for (const driver of this.list()) {
      if (driver.matches(spec)) {
        return driver;
      }
    }
    return undefined;
  }

  /** System proxy detector used for agent launches in `mode: "system"`. */
  get detectSystemProxy(): () => Promise<DetectedSystemProxy> {
    return this.detectSystemProxyFn;
  }

  /** Build a standard `AgentHandlerFactory` delegating live launches to this registry. */
  createHandlerFactory(options?: {
    detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  }): AgentHandlerFactory {
    const resolveSystemProxy = options?.detectSystemProxy ?? this.detectSystemProxyFn;

    const factory: AgentHandlerFactory = async (input) => {
      if (input.signal?.aborted) {
        throw new AapError("cancelled", `agent ${input.spec.agentId} startup was cancelled`);
      }
      const driver = this.resolve(input.spec);
      if (!driver) {
        throw new AapError(
          "not_found",
          `No registered agent driver matched ${input.spec.agentId} (protocol=${input.spec.protocol}, native=${input.spec.native ?? "none"})`,
        );
      }
      const proxyMode = (input.spec.proxy ?? DEFAULT_PROXY_CONFIG).mode;
      const systemProxy =
        proxyMode === "system"
          ? await resolveSystemProxy().catch(() => NO_SYSTEM_PROXY)
          : NO_SYSTEM_PROXY;
      if (input.signal?.aborted) {
        throw new AapError("cancelled", `agent ${input.spec.agentId} startup was cancelled`);
      }
      const env = buildAgentChildEnv(input.spec, systemProxy);
      return driver.launch({ ...input, env });
    };

    factory.resolveStartupTimeoutMs = (spec, defaultMs) => {
      const driver = this.resolve(spec);
      if (!driver?.resolveStartupTimeoutMs) return defaultMs;
      return driver.resolveStartupTimeoutMs(spec, defaultMs, buildAgentChildEnv(spec));
    };

    return factory;
  }
}

/**
 * Helper to define a self-contained Cordis v4 Agent Driver Plugin.
 * Mounting the plugin registers the driver; disposing its Fiber unregisters it.
 */
export function defineAgentDriverPlugin<TConfig = void>(
  name: string,
  createDriver: (config: TConfig, ctx: Context) => AgentDriver,
): Component.Object<TConfig> & { readonly inject: readonly ["agentDrivers"] } {
  return {
    name,
    inject: ["agentDrivers"] as const,
    apply(ctx: Context, config: TConfig) {
      ctx.agentDrivers.register(createDriver(config, ctx));
    },
  };
}

declare module "cordis" {
  interface Context {
    agentDrivers: AgentDriverRegistryService;
  }
}
