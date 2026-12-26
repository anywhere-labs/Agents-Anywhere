/**
 * Private internal MeshCall contract between Connector Core (`local` user) and the
 * isolated Agent Plugin Host subprocess (`plugin_host` user) over `LocalRouterHost`.
 *
 * Wave P1 extends the Wave P0 shell with full plugin catalog discovery, lifecycle control,
 * probe/action/usage/config/MCP facet dispatch, scoped plugin KV storage, and transparent
 * AAP unary + streaming RPC forwarding.
 */

import { mutates, query, service, stream, z, type RpcContext } from "meshcall";

import { PLUGIN_HOST_SERVICE, PLUGIN_RUNTIME_SERVICE } from "../host/local-router-host.js";
import type {
  AgentAuthCheckContext,
  AgentAuthCheckResult,
  AgentBeforeUpdateContext,
  AgentBeforeUpdateResult,
  AgentLaunchMode,
  AgentPluginManifest,
  AgentProbeContext,
  AgentProbeResult,
  AgentSignOutResult,
  AgentUpdateCheckContext,
  AgentUpdateCheckResult,
  AgentUsageSnapshot,
  InitialAgentCatalog,
  McpConfigDiffEntry,
  McpScopeKind,
  McpServerConfigEntry,
  PluginActionResult,
  PluginAddonStatus,
  RuntimeSessionHintsPatch,
  RuntimeSessionHintsSnapshot,
} from "../plugin-sdk/index.js";
import type {
  AgentConfigApplyInput,
  AgentConfigApplyResult,
  AgentConfigDiffResult,
  AgentConfigInspection,
  AgentConfigRestoreResult,
} from "../runtime/agent-config/types.js";
import type { AgentInstallMethod, AgentPlatform } from "../runtime/agents/agent-catalog.js";
import {
  AAP_STREAM_METHODS,
  AAP_UNARY_METHODS,
  type AapStreamMethod,
  type AapUnaryMethod,
} from "./aap-proxy.js";

export const PluginLogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type PluginLogLevel = z.infer<typeof PluginLogLevelSchema>;

export const PluginHostPingOutputSchema = z
  .object({
    ok: z.boolean(),
    core_pid: z.number().int(),
    safe_mode: z.boolean(),
  })
  .meta({ id: "PluginHostPingOutput" });
export type PluginHostPingOutput = z.infer<typeof PluginHostPingOutputSchema>;

export const PluginHostOkOutputSchema = z
  .object({
    ok: z.boolean(),
  })
  .meta({ id: "PluginHostOkOutput" });

export const PluginHostKvOutputSchema = z
  .object({
    value: z.string().nullable(),
  })
  .meta({ id: "PluginHostKvOutput" });

export const PluginSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    version: z.string(),
    source: z.enum(["builtin", "user"]),
    enabled: z.boolean(),
    status: z.enum(["loaded", "disabled", "error"]),
    error: z.string().nullable().optional(),
  })
  .meta({ id: "PluginSummary" });
export type PluginSummary = z.infer<typeof PluginSummarySchema>;

export const PluginRuntimeHealthOutputSchema = z
  .object({
    ok: z.boolean(),
    pid: z.number().int(),
    instance_id: z.string(),
    safe_mode: z.boolean(),
    plugins_loaded: z.number().int(),
    uptime_ms: z.number().int(),
  })
  .meta({ id: "PluginRuntimeHealthOutput" });
export type PluginRuntimeHealthOutput = z.infer<typeof PluginRuntimeHealthOutputSchema>;

export const PluginRuntimeListOutputSchema = z
  .object({
    plugins: z.array(PluginSummarySchema),
  })
  .meta({ id: "PluginRuntimeListOutput" });
export type PluginRuntimeListOutput = z.infer<typeof PluginRuntimeListOutputSchema>;

export const PluginCatalogOutputSchema = z
  .object({
    agents: z.array(z.record(z.string(), z.unknown())),
  })
  .meta({ id: "PluginCatalogOutput" });

export const PluginPayloadOutputSchema = z
  .object({
    payload: z.unknown(),
  })
  .meta({ id: "PluginPayloadOutput" });

export const PluginStartAgentOutputSchema = z
  .object({
    agent_id: z.string(),
    protocol_version: z.union([z.literal(1), z.literal(2)]).nullable(),
    runtime_epoch: z.number().int().positive(),
  })
  .meta({ id: "PluginStartAgentOutput" });

export const PluginUpdateAgentRuntimeOutputSchema = z
  .object({
    restart_required: z.boolean(),
  })
  .meta({ id: "PluginUpdateAgentRuntimeOutput" });

export const PluginStartupTimeoutOutputSchema = z
  .object({
    timeout_ms: z.number().int().positive(),
  })
  .meta({ id: "PluginStartupTimeoutOutput" });

export const AgentLaunchModeSchema = z.enum(["interactive", "background_reconnect"]);

export const RuntimeSessionHintsSnapshotSchema = z
  .object({
    autoTitleEnabled: z.boolean().optional(),
    autoTitleAllowedSessions: z.array(z.string()).optional(),
    forkParents: z.record(z.string(), z.string()).optional(),
    resolvedInteractions: z.record(z.string(), z.array(z.string())).optional(),
  })
  .meta({ id: "RuntimeSessionHintsSnapshot" });

export const RuntimeSessionHintsPatchSchema = z
  .object({
    autoTitleEnabled: z.boolean().optional(),
    autoTitleAllowedSessions: z.array(z.string()).optional(),
    addAutoTitleAllowed: z.array(z.string()).optional(),
    removeAutoTitleAllowed: z.array(z.string()).optional(),
    forkParentsSet: z.record(z.string(), z.string().nullable()).optional(),
    resolvedInteractionsAdd: z.record(z.string(), z.array(z.string())).optional(),
    resolvedInteractionsClear: z.array(z.string()).optional(),
  })
  .meta({ id: "RuntimeSessionHintsPatch" });

export interface PluginAgentExitedEvent {
  readonly agentId: string;
  readonly runtimeEpoch: number;
  readonly reason: string;
  readonly code?: number | null;
  readonly signal?: string | null;
}

export const PluginAapStreamEventSchema = z
  .object({
    event: z.unknown(),
  })
  .meta({ id: "PluginAapStreamEvent" });

const AapUnaryMethodSchema = z.enum(AAP_UNARY_METHODS);
const AapStreamMethodSchema = z.enum(AAP_STREAM_METHODS);
const PlatformSchema = z.enum(["macos", "linux", "windows"]);
const InstallMethodIdSchema = z.enum(["script", "npm", "brew", "winget", "uv"]);
const McpScopeSchema = z.enum(["user", "project"]);

/** Bootstrap envelope sent once from Connector Core to the Plugin Host over stdin. */
export interface PluginHostBootstrapMessage {
  readonly v: 1;
  readonly router_url: string;
  readonly username: string;
  readonly password: string;
  readonly instance_id: string;
  readonly safe_mode: boolean;
  readonly data_dir: string;
  readonly load_default_builtins?: boolean;
  readonly builtin_plugin_dirs?: readonly string[];
  readonly user_plugin_dirs?: readonly string[];
  readonly disabled_plugin_ids?: readonly string[];
  readonly allow_builtin_override?: boolean;
}

/** Single-line readiness event emitted by Plugin Host on stdout once registered on the Router. */
export interface PluginHostReadyMessage {
  readonly v: 1;
  readonly event: "ready";
  readonly pid: number;
  readonly instance_id: string;
  readonly safe_mode: boolean;
}

export interface PluginHostControlHandlers {
  readonly isSafeMode: () => boolean;
  readonly onEmitLog: (
    pluginId: string,
    level: PluginLogLevel,
    message: string,
    fields?: Record<string, unknown>,
  ) => void;
  readonly onAgentExited?: (event: PluginAgentExitedEvent) => void;
  readonly getPluginKv?: (pluginId: string, key: string) => string | null;
  readonly setPluginKv?: (pluginId: string, key: string, value: string | null) => void;
}

@service(PLUGIN_HOST_SERVICE, {
  targeted: false,
  description: "Minimal host capabilities exposed by Connector Core exclusively to the isolated Plugin Host.",
})
export class PluginHostControlService {
  private readonly _handlers: PluginHostControlHandlers;

  constructor(handlers: PluginHostControlHandlers) {
    this._handlers = handlers;
  }

  @query({
    description: "Verify connectivity from the isolated Plugin Host back to Connector Core.",
    output: PluginHostPingOutputSchema,
  })
  async ping(_ctx: RpcContext): Promise<PluginHostPingOutput> {
    return {
      ok: true,
      core_pid: process.pid,
      safe_mode: this._handlers.isSafeMode(),
    };
  }

  @mutates({
    description: "Forward a structured log entry from the isolated Plugin Host into Connector Core's LogStore.",
    idempotent: true,
    input: {
      plugin_id: z.string().min(1).max(128),
      level: PluginLogLevelSchema,
      message: z.string().min(1).max(4096),
      fields: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginHostOkOutputSchema,
  })
  async emit_log(
    plugin_id: string,
    level: PluginLogLevel,
    message: string,
    fields: Record<string, unknown> | undefined,
    _ctx: RpcContext,
  ): Promise<{ ok: boolean }> {
    this._handlers.onEmitLog(plugin_id, level, message, fields);
    return { ok: true };
  }

  @query({
    description: "Read a plugin-scoped key/value entry managed by Connector Core.",
    input: {
      plugin_id: z.string().min(1).max(128),
      key: z.string().min(1).max(256),
    },
    output: PluginHostKvOutputSchema,
  })
  async get_plugin_kv(plugin_id: string, key: string, _ctx: RpcContext): Promise<{ value: string | null }> {
    return { value: this._handlers.getPluginKv?.(plugin_id, key) ?? null };
  }

  @mutates({
    description: "Write or delete a plugin-scoped key/value entry managed by Connector Core.",
    idempotent: true,
    input: {
      plugin_id: z.string().min(1).max(128),
      key: z.string().min(1).max(256),
      value: z.string().max(65536).nullable(),
    },
    output: PluginHostOkOutputSchema,
  })
  async set_plugin_kv(
    plugin_id: string,
    key: string,
    value: string | null,
    _ctx: RpcContext,
  ): Promise<{ ok: boolean }> {
    this._handlers.setPluginKv?.(plugin_id, key, value);
    return { ok: true };
  }

  @mutates({
    description: "Notify Connector Core that a live plugin agent runtime exited unexpectedly.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1).max(128),
      runtime_epoch: z.number().int().positive(),
      reason: z.string().min(1).max(2048),
      code: z.number().int().nullable().optional(),
      signal: z.string().max(64).nullable().optional(),
    },
    output: PluginHostOkOutputSchema,
  })
  async notify_agent_exited(
    agent_id: string,
    runtime_epoch: number,
    reason: string,
    code: number | null | undefined,
    signal: string | null | undefined,
    _ctx: RpcContext,
  ): Promise<{ ok: boolean }> {
    this._handlers.onAgentExited?.({
      agentId: agent_id,
      runtimeEpoch: runtime_epoch,
      reason,
      ...(code !== undefined ? { code } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return { ok: true };
  }
}

export interface PluginRuntimeHandlers {
  readonly instanceId: string;
  readonly safeMode: boolean;
  readonly startedAtMs: number;
  readonly listPlugins: () => readonly PluginSummary[];
  readonly listCatalog: () => readonly AgentPluginManifest[];
  readonly enablePlugin: (pluginId: string) => Promise<PluginSummary>;
  readonly disablePlugin: (pluginId: string) => Promise<PluginSummary>;
  readonly reloadPlugin: (pluginId: string) => Promise<PluginSummary>;
  readonly probeAgent: (agentId: string, ctx: AgentProbeContext) => Promise<AgentProbeResult>;
  readonly resolveStartupTimeout?: (
    agentId: string,
    defaultMs: number,
    args: readonly string[],
    env: Record<string, string>,
  ) => Promise<number>;
  readonly checkAuthStatus?: (
    agentId: string,
    ctx: AgentAuthCheckContext,
  ) => Promise<AgentAuthCheckResult>;
  readonly signOutAgent?: (
    agentId: string,
    ctx: {
      env: Record<string, string>;
      program?: string | null;
      settings?: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ) => Promise<AgentSignOutResult>;
  readonly checkAgentUpdate?: (
    agentId: string,
    ctx: AgentUpdateCheckContext,
  ) => Promise<AgentUpdateCheckResult>;
  readonly prepareAgentUpdate?: (
    agentId: string,
    ctx: AgentBeforeUpdateContext,
  ) => Promise<AgentBeforeUpdateResult>;
  readonly setBaseEnv?: (env: Record<string, string>) => void;
  readonly startAgent: (params: {
    agentId: string;
    title: string;
    defaultCwd: string;
    command?: string | null;
    args: readonly string[];
    env: Record<string, string>;
    settings: Record<string, unknown>;
    launchMode?: AgentLaunchMode;
    initialCatalog?: InitialAgentCatalog;
    sessionHints?: RuntimeSessionHintsSnapshot;
    signal?: AbortSignal;
  }) => Promise<{ agentId: string; protocolVersion: 1 | 2 | null; runtimeEpoch: number }>;
  readonly updateAgentRuntime: (params: {
    agentId: string;
    settings?: Record<string, unknown>;
    hintsPatch?: RuntimeSessionHintsPatch;
  }) => Promise<{ restartRequired: boolean }>;
  readonly stopAgent: (agentId: string) => Promise<void>;
  readonly getAddonStatus: (
    agentId: string,
    env: Record<string, string>,
    settings: Record<string, unknown>,
  ) => Promise<PluginAddonStatus | null>;
  readonly invokeAction: (
    agentId: string,
    actionId: string,
    input: Record<string, unknown>,
    env: Record<string, string>,
    settings: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<PluginActionResult>;
  readonly readUsage: (
    agentId: string,
    env: Record<string, string>,
    program: string | null | undefined,
    refresh: boolean | undefined,
  ) => Promise<AgentUsageSnapshot>;
  readonly inspectConfig: (agentId: string, env: Record<string, string>) => Promise<AgentConfigInspection>;
  readonly diffConfig: (
    agentId: string,
    input: AgentConfigApplyInput,
    env: Record<string, string>,
  ) => Promise<AgentConfigDiffResult>;
  readonly applyConfig: (
    agentId: string,
    input: AgentConfigApplyInput,
    env: Record<string, string>,
  ) => Promise<AgentConfigApplyResult>;
  readonly restoreConfig: (agentId: string, env: Record<string, string>) => Promise<AgentConfigRestoreResult>;
  readonly listMcp: (
    agentId: string,
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string>,
  ) => Promise<readonly McpServerConfigEntry[]>;
  readonly diffMcp: (
    agentId: string,
    servers: readonly McpServerConfigEntry[],
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string>,
  ) => Promise<readonly McpConfigDiffEntry[]>;
  readonly applyMcp: (
    agentId: string,
    servers: readonly McpServerConfigEntry[],
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string>,
  ) => Promise<{ ok: boolean; changed: number }>;
  readonly removeMcp: (
    agentId: string,
    serverId: string,
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string>,
  ) => Promise<{ ok: boolean }>;
  readonly aapUnary: (
    agentId: string,
    method: AapUnaryMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly aapStream: (
    agentId: string,
    method: AapStreamMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => AsyncIterable<unknown>;
}

@service(PLUGIN_RUNTIME_SERVICE, {
  targeted: true,
  description: "Internal Cordis Plugin Host runtime service called exclusively by Connector Core.",
})
export class PluginRuntimeService {
  private readonly _handlers: PluginRuntimeHandlers;

  constructor(handlers: PluginRuntimeHandlers) {
    this._handlers = handlers;
  }

  @query({
    description: "Report isolated Plugin Host process health, Safe Mode status, and loaded plugin count.",
    output: PluginRuntimeHealthOutputSchema,
  })
  async health(_ctx: RpcContext): Promise<PluginRuntimeHealthOutput> {
    const plugins = this._handlers.listPlugins();
    return {
      ok: true,
      pid: process.pid,
      instance_id: this._handlers.instanceId,
      safe_mode: this._handlers.safeMode,
      plugins_loaded: plugins.filter((p) => p.status === "loaded").length,
      uptime_ms: Math.max(0, Date.now() - this._handlers.startedAtMs),
    };
  }

  @query({
    description: "List all built-in and user plugins registered inside the isolated Plugin Host.",
    output: PluginRuntimeListOutputSchema,
  })
  async list_plugins(_ctx: RpcContext): Promise<{ plugins: PluginSummary[] }> {
    return { plugins: [...this._handlers.listPlugins()] };
  }

  @query({
    description: "Return merged dynamic Agent manifests (including compiled monochrome icons and settings/action schemas).",
    output: PluginCatalogOutputSchema,
  })
  async list_catalog(_ctx: RpcContext): Promise<{ agents: Record<string, unknown>[] }> {
    return { agents: this._handlers.listCatalog() as unknown as Record<string, unknown>[] };
  }

  @mutates({
    description: "Enable a discovered plugin inside the Plugin Host Cordis tree.",
    idempotent: true,
    input: { plugin_id: z.string().min(1) },
    output: PluginSummarySchema,
  })
  async enable_plugin(plugin_id: string, _ctx: RpcContext): Promise<PluginSummary> {
    return this._handlers.enablePlugin(plugin_id);
  }

  @mutates({
    description: "Disable a plugin and dispose its Cordis child Fiber.",
    idempotent: true,
    input: { plugin_id: z.string().min(1) },
    output: PluginSummarySchema,
  })
  async disable_plugin(plugin_id: string, _ctx: RpcContext): Promise<PluginSummary> {
    return this._handlers.disablePlugin(plugin_id);
  }

  @mutates({
    description: "Hot-reload a plugin by disposing and re-importing its Cordis child Fiber.",
    idempotent: true,
    input: { plugin_id: z.string().min(1) },
    output: PluginSummarySchema,
  })
  async reload_plugin(plugin_id: string, _ctx: RpcContext): Promise<PluginSummary> {
    return this._handlers.reloadPlugin(plugin_id);
  }

  @query({
    description: "Run a plugin's installation/version probe for one agent.",
    input: {
      agent_id: z.string().min(1),
      platform: PlatformSchema,
      env: z.record(z.string(), z.string()),
      custom_command: z.string().nullable().optional(),
      args: z.array(z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async probe_agent(
    agent_id: string,
    platform: AgentPlatform,
    env: Record<string, string>,
    custom_command: string | null | undefined,
    args: string[] | undefined,
    settings: Record<string, unknown> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    const res = await this._handlers.probeAgent(agent_id, {
      platform,
      env,
      ...(custom_command !== undefined ? { customCommand: custom_command } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(settings !== undefined ? { settings } : {}),
    });
    return { payload: res };
  }

  @query({
    description: "Resolve a plugin agent's startup timeout budget (e.g. DSH bridge cold-start timeout).",
    input: {
      agent_id: z.string().min(1),
      default_ms: z.number().int().positive(),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginStartupTimeoutOutputSchema,
  })
  async resolve_startup_timeout(
    agent_id: string,
    default_ms: number,
    args: string[] | undefined,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ timeout_ms: number }> {
    const timeout = this._handlers.resolveStartupTimeout
      ? await this._handlers.resolveStartupTimeout(agent_id, default_ms, args ?? [], env ?? {})
      : default_ms;
    return { timeout_ms: Math.max(1, Math.round(timeout)) };
  }

  @query({
    description: "Inspect a plugin agent's read-only authentication status.",
    input: {
      agent_id: z.string().min(1),
      installed: z.boolean().optional(),
      program: z.string().nullable().optional(),
      env: z.record(z.string(), z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
      active_provider: z
        .object({
          name: z.string(),
          hasKey: z.boolean(),
          official: z.boolean(),
        })
        .nullable()
        .optional(),
      runtime_descriptor: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async check_auth_status(
    agent_id: string,
    installed: boolean | undefined,
    program: string | null | undefined,
    env: Record<string, string> | undefined,
    settings: Record<string, unknown> | undefined,
    active_provider: { name: string; hasKey: boolean; official: boolean } | null | undefined,
    runtime_descriptor: Record<string, unknown> | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    if (!this._handlers.checkAuthStatus) {
      return { payload: { authenticated: false, status: "unknown", account: null, detail: null } };
    }
    const res = await this._handlers.checkAuthStatus(agent_id, {
      env: env ?? {},
      ...(installed !== undefined ? { installed } : {}),
      ...(program !== undefined ? { program } : {}),
      ...(settings !== undefined ? { settings } : {}),
      ...(active_provider !== undefined ? { activeProvider: active_provider } : {}),
      ...(runtime_descriptor !== undefined
        ? { runtimeDescriptor: runtime_descriptor as unknown as AgentAuthCheckContext["runtimeDescriptor"] }
        : {}),
      signal: ctx.signal,
    });
    return { payload: res };
  }

  @mutates({
    description: "Run non-interactive sign-out for a plugin agent (CLI logout or live AAP logout).",
    input: {
      agent_id: z.string().min(1),
      program: z.string().nullable().optional(),
      env: z.record(z.string(), z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async sign_out_agent(
    agent_id: string,
    program: string | null | undefined,
    env: Record<string, string> | undefined,
    settings: Record<string, unknown> | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    if (!this._handlers.signOutAgent) {
      return { payload: { ok: false, detail: `${agent_id} does not support sign-out` } };
    }
    const res = await this._handlers.signOutAgent(agent_id, {
      env: env ?? {},
      ...(program !== undefined ? { program } : {}),
      ...(settings !== undefined ? { settings } : {}),
      signal: ctx.signal,
    });
    return { payload: res };
  }

  @query({
    description: "Check upstream latest version and update plan metadata for a plugin agent.",
    input: {
      agent_id: z.string().min(1),
      platform: PlatformSchema.optional(),
      env: z.record(z.string(), z.string()).optional(),
      program: z.string().nullable().optional(),
      current_version: z.string().nullable().optional(),
      available_methods: z
        .array(
          z.object({
            id: InstallMethodIdSchema,
            command: z.string(),
            available: z.boolean(),
          }),
        )
        .optional(),
      external_npm_available: z.boolean().optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async check_agent_update(
    agent_id: string,
    platform: AgentPlatform | undefined,
    env: Record<string, string> | undefined,
    program: string | null | undefined,
    current_version: string | null | undefined,
    available_methods:
      | Array<{ id: AgentInstallMethod["id"]; command: string; available: boolean }>
      | undefined,
    external_npm_available: boolean | undefined,
    settings: Record<string, unknown> | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    const resolvedPlatform: AgentPlatform =
      platform ?? (process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux");
    if (!this._handlers.checkAgentUpdate) {
      return { payload: { supported: false, status: "unsupported", updateAvailable: false, canUpdate: false } };
    }
    const res = await this._handlers.checkAgentUpdate(agent_id, {
      platform: resolvedPlatform,
      env: env ?? {},
      ...(program !== undefined ? { program } : {}),
      ...(current_version !== undefined ? { currentVersion: current_version } : {}),
      ...(available_methods !== undefined ? { availableMethods: available_methods } : {}),
      ...(external_npm_available !== undefined ? { externalNpmAvailable: external_npm_available } : {}),
      ...(settings !== undefined ? { settings } : {}),
      signal: ctx.signal,
    });
    return { payload: res };
  }

  @mutates({
    description: "Run a plugin agent's pre-update preparation hook (ops.beforeUpdate).",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      platform: PlatformSchema.optional(),
      env: z.record(z.string(), z.string()).optional(),
      program: z.string().nullable().optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
      execute: z.boolean().optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async prepare_agent_update(
    agent_id: string,
    platform: AgentPlatform | undefined,
    env: Record<string, string> | undefined,
    program: string | null | undefined,
    settings: Record<string, unknown> | undefined,
    execute: boolean | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    const resolvedPlatform: AgentPlatform =
      platform ?? (process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux");
    if (!this._handlers.prepareAgentUpdate) {
      return { payload: { stopRunning: resolvedPlatform === "windows", preCommands: [], fallbackManagers: [] } };
    }
    const res = await this._handlers.prepareAgentUpdate(agent_id, {
      platform: resolvedPlatform,
      env: env ?? {},
      ...(program !== undefined ? { program } : {}),
      ...(settings !== undefined ? { settings } : {}),
      ...(execute !== undefined ? { execute } : {}),
      signal: ctx.signal,
    });
    return { payload: res };
  }

  @mutates({
    description: "Update the Plugin Host's baseline process environment used as defaults for execution RPCs.",
    idempotent: true,
    input: {
      env: z.record(z.string(), z.string()),
    },
    output: PluginHostOkOutputSchema,
  })
  async set_base_env(
    env: Record<string, string>,
    _ctx: RpcContext,
  ): Promise<{ ok: boolean }> {
    this._handlers.setBaseEnv?.(env);
    return { ok: true };
  }

  @mutates({
    description: "Start a registered plugin agent runtime inside the isolated Plugin Host.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      title: z.string().min(1),
      default_cwd: z.string().min(1),
      command: z.string().nullable().optional(),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
      launch_mode: AgentLaunchModeSchema.optional(),
      initial_catalog: z.record(z.string(), z.unknown()).optional(),
      session_hints: RuntimeSessionHintsSnapshotSchema.optional(),
    },
    output: PluginStartAgentOutputSchema,
  })
  async start_agent(
    agent_id: string,
    title: string,
    default_cwd: string,
    command: string | null | undefined,
    args: string[] | undefined,
    env: Record<string, string> | undefined,
    settings: Record<string, unknown> | undefined,
    launch_mode: AgentLaunchMode | undefined,
    initial_catalog: Record<string, unknown> | undefined,
    session_hints: RuntimeSessionHintsSnapshot | undefined,
    ctx: RpcContext,
  ): Promise<{ agent_id: string; protocol_version: 1 | 2 | null; runtime_epoch: number }> {
    const res = await this._handlers.startAgent({
      agentId: agent_id,
      title,
      defaultCwd: default_cwd,
      ...(command !== undefined ? { command } : {}),
      args: args ?? [],
      env: env ?? {},
      settings: settings ?? {},
      ...(launch_mode !== undefined ? { launchMode: launch_mode } : {}),
      ...(initial_catalog !== undefined
        ? { initialCatalog: initial_catalog as unknown as InitialAgentCatalog }
        : {}),
      ...(session_hints !== undefined ? { sessionHints: session_hints } : {}),
      signal: ctx.signal,
    });
    return {
      agent_id: res.agentId,
      protocol_version: res.protocolVersion,
      runtime_epoch: res.runtimeEpoch,
    };
  }

  @mutates({
    description: "Push live settings or session hint updates to a running plugin agent runtime.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      settings: z.record(z.string(), z.unknown()).optional(),
      hints_patch: RuntimeSessionHintsPatchSchema.optional(),
    },
    output: PluginUpdateAgentRuntimeOutputSchema,
  })
  async update_agent_runtime(
    agent_id: string,
    settings: Record<string, unknown> | undefined,
    hints_patch: RuntimeSessionHintsPatch | undefined,
    _ctx: RpcContext,
  ): Promise<{ restart_required: boolean }> {
    const res = await this._handlers.updateAgentRuntime({
      agentId: agent_id,
      ...(settings !== undefined ? { settings } : {}),
      ...(hints_patch !== undefined ? { hintsPatch: hints_patch } : {}),
    });
    return { restart_required: res.restartRequired };
  }

  @mutates({
    description: "Stop a running plugin agent runtime and release its handle.",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: PluginHostOkOutputSchema,
  })
  async stop_agent(agent_id: string, _ctx: RpcContext): Promise<{ ok: boolean }> {
    await this._handlers.stopAgent(agent_id);
    return { ok: true };
  }

  @query({
    description: "Read a plugin agent's declarative addon/integration status panel.",
    input: {
      agent_id: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async get_addon_status(
    agent_id: string,
    env: Record<string, string> | undefined,
    settings: Record<string, unknown> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.getAddonStatus(agent_id, env ?? {}, settings ?? {}) };
  }

  @mutates({
    description: "Invoke a declared maintenance or integration action on a plugin agent.",
    input: {
      agent_id: z.string().min(1),
      action_id: z.string().min(1),
      input: z.record(z.string(), z.unknown()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async invoke_action(
    agent_id: string,
    action_id: string,
    input: Record<string, unknown> | undefined,
    env: Record<string, string> | undefined,
    settings: Record<string, unknown> | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    const res = await this._handlers.invokeAction(
      agent_id,
      action_id,
      input ?? {},
      env ?? {},
      settings ?? {},
      ctx.signal,
    );
    return { payload: res };
  }

  @query({
    description: "Read subscription quota/usage information from a plugin agent.",
    input: {
      agent_id: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
      program: z.string().nullable().optional(),
      refresh: z.boolean().optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async read_usage(
    agent_id: string,
    env: Record<string, string> | undefined,
    program: string | null | undefined,
    refresh: boolean | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.readUsage(agent_id, env ?? {}, program, refresh) };
  }

  @query({
    description: "Inspect a plugin agent's native model/provider configuration on disk.",
    input: {
      agent_id: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async inspect_config(
    agent_id: string,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.inspectConfig(agent_id, env ?? {}) };
  }

  @query({
    description: "Preview a model gateway/provider configuration diff for a plugin agent.",
    input: {
      agent_id: z.string().min(1),
      input: z.record(z.string(), z.unknown()),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async diff_config(
    agent_id: string,
    input: Record<string, unknown>,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return {
      payload: await this._handlers.diffConfig(
        agent_id,
        input as unknown as AgentConfigApplyInput,
        env ?? {},
      ),
    };
  }

  @mutates({
    description: "Apply a single model gateway/provider configuration payload to a plugin agent.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      input: z.record(z.string(), z.unknown()),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async apply_config(
    agent_id: string,
    input: Record<string, unknown>,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return {
      payload: await this._handlers.applyConfig(
        agent_id,
        input as unknown as AgentConfigApplyInput,
        env ?? {},
      ),
    };
  }

  @mutates({
    description: "Restore a plugin agent's backed-up native configuration.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async restore_config(
    agent_id: string,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.restoreConfig(agent_id, env ?? {}) };
  }

  @query({
    description: "List MCP servers configured for a plugin agent.",
    input: {
      agent_id: z.string().min(1),
      scope: McpScopeSchema,
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async list_mcp(
    agent_id: string,
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.listMcp(agent_id, scope, cwd, env ?? {}) };
  }

  @query({
    description: "Preview MCP server sync diff for a plugin agent.",
    input: {
      agent_id: z.string().min(1),
      servers: z.array(z.record(z.string(), z.unknown())),
      scope: McpScopeSchema,
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async diff_mcp(
    agent_id: string,
    servers: Record<string, unknown>[],
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return {
      payload: await this._handlers.diffMcp(
        agent_id,
        servers as unknown as readonly McpServerConfigEntry[],
        scope,
        cwd,
        env ?? {},
      ),
    };
  }

  @mutates({
    description: "Apply MCP server entries to a plugin agent's native configuration.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      servers: z.array(z.record(z.string(), z.unknown())),
      scope: McpScopeSchema,
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async apply_mcp(
    agent_id: string,
    servers: Record<string, unknown>[],
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return {
      payload: await this._handlers.applyMcp(
        agent_id,
        servers as unknown as readonly McpServerConfigEntry[],
        scope,
        cwd,
        env ?? {},
      ),
    };
  }

  @mutates({
    description: "Remove a single MCP server entry from a plugin agent's native configuration.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      server_id: z.string().min(1),
      scope: McpScopeSchema,
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async remove_mcp(
    agent_id: string,
    server_id: string,
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.removeMcp(agent_id, server_id, scope, cwd, env ?? {}) };
  }

  @mutates({
    description: "Forward a unary AAP request to a running plugin agent inside the isolated Plugin Host.",
    input: {
      agent_id: z.string().min(1),
      method: AapUnaryMethodSchema,
      params: z.record(z.string(), z.unknown()),
    },
    output: PluginPayloadOutputSchema,
  })
  async aap_call(
    agent_id: string,
    method: AapUnaryMethod,
    params: Record<string, unknown>,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    const result = await this._handlers.aapUnary(agent_id, method, params, ctx.signal);
    return { payload: result };
  }

  @stream({
    description: "Forward a streaming AAP subscription from a running plugin agent with AbortSignal propagation.",
    input: {
      agent_id: z.string().min(1),
      method: AapStreamMethodSchema,
      params: z.record(z.string(), z.unknown()),
    },
    output: PluginAapStreamEventSchema,
  })
  async *aap_stream(
    agent_id: string,
    method: AapStreamMethod,
    params: Record<string, unknown>,
    ctx: RpcContext,
  ): AsyncIterable<{ event: unknown }> {
    for await (const event of this._handlers.aapStream(agent_id, method, params, ctx.signal)) {
      if (ctx.signal.aborted) return;
      yield { event };
    }
  }
}
