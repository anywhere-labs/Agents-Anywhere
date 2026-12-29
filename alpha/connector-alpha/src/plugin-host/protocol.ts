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
import type { AgentStartResult } from "./agent-platform-service.js";
import { serializeAapError } from "./aap-proxy.js";
import type {
  AgentAuthCheckContext,
  ActivationResult,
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
  type AapStreamMethod,
  type AapUnaryMethod,
} from "./aap-proxy.js";
import {
  AapStreamMethodSchema,
  AapUnaryMethodSchema,
  AgentLaunchModeSchema,
  CustomAgentLaunchSchema,
  InstallMethodIdSchema,
  McpScopeSchema,
  PlatformSchema,
  PluginAapStreamEventSchema,
  PluginCatalogOutputSchema,
  PluginHostKvOutputSchema,
  PluginHostOkOutputSchema,
  PluginHostPingOutputSchema,
  PluginLogLevelSchema,
  PluginPayloadOutputSchema,
  PluginRuntimeHealthOutputSchema,
  PluginRuntimeListOutputSchema,
  type PluginStartAgentOutput,
  PluginStartAgentOutputSchema,
  PluginStartupTimeoutOutputSchema,
  PluginSummarySchema,
  PluginUpdateAgentRuntimeOutputSchema,
  type PluginUpdateAgentRuntimeOutput,
  type RuntimeSettingsResult,
  RuntimeSessionHintsPatchSchema,
  RuntimeSessionHintsSnapshotSchema,
  type CustomAgentLaunchSpec,
  type PluginAgentExitedEvent,
  type PluginHostBootstrapMessage,
  type PluginHostPingOutput,
  type PluginHostReadyMessage,
  type PluginLogLevel,
  type PluginRuntimeHealthOutput,
  type PluginSummary,
} from "./schemas.js";

export * from "./schemas.js";

export interface PluginHostControlHandlers {
  readonly isSafeMode: () => boolean;
  readonly onEmitLog: (
    pluginId: string,
    level: PluginLogLevel,
    message: string,
    fields?: Record<string, unknown>,
  ) => void;
  readonly onAgentExited?: (event: PluginAgentExitedEvent) => void;
  readonly onManifestChange?: (manifest: AgentPluginManifest) => void;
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
    description: "Refresh one registered Agent after its local Cordis services change.",
    idempotent: true,
    input: { manifest: z.record(z.string(), z.unknown()) },
    output: PluginHostOkOutputSchema,
  })
  async notify_agent_manifest(manifest: Record<string, unknown>, _ctx: RpcContext) {
    this._handlers.onManifestChange?.(manifest as unknown as AgentPluginManifest);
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
  readonly rescanPlugins?: (opts?: {
    readonly reloadPluginId?: string;
    readonly removePluginId?: string;
  }) => Promise<readonly PluginSummary[]>;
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
    expectedEpoch?: number | null,
  ) => Promise<AgentSignOutResult>;
  readonly finishAgentOperation?: (
    agentId: string, operation: "sign-in" | "install" | "update",
    platform: AgentPlatform, ok: boolean, expectedEpoch: number | null,
  ) => Promise<ActivationResult>;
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
    customLaunch?: CustomAgentLaunchSpec;
    signal?: AbortSignal;
  }) => Promise<AgentStartResult>;
  readonly updateAgentRuntime: (params: {
    agentId: string;
    expectedEpoch?: number;
    settings?: Record<string, unknown>;
    hintsPatch?: RuntimeSessionHintsPatch;
  }) => Promise<RuntimeSettingsResult>;
  readonly canRestartAgent?: (agentId: string, runtimeEpoch: number) => Promise<boolean>;
  readonly stopAgent: (agentId: string, expectedEpoch?: number) => Promise<void>;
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
    expectedEpoch?: number | null,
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
    expectedEpoch?: number | null,
  ) => Promise<AgentConfigApplyResult & ActivationResult>;
  readonly restoreConfig: (
    agentId: string, env: Record<string, string>, expectedEpoch?: number | null,
  ) => Promise<AgentConfigRestoreResult & ActivationResult>;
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
    expectedEpoch?: number | null,
  ) => Promise<{ ok: boolean; changed: number } & ActivationResult>;
  readonly removeMcp: (
    agentId: string,
    serverId: string,
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string>,
    expectedEpoch?: number | null,
  ) => Promise<{ ok: boolean } & ActivationResult>;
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

  @mutates({
    description: "Rescan user plugin directories, mounting newly installed plugins and unloading removed ones.",
    idempotent: true,
    input: {
      reload_plugin_id: z.string().min(1).optional(),
      remove_plugin_id: z.string().min(1).optional(),
    },
    output: PluginRuntimeListOutputSchema,
  })
  async rescan_plugins(
    reload_plugin_id: string | undefined,
    remove_plugin_id: string | undefined,
    _ctx: RpcContext,
  ): Promise<{ plugins: PluginSummary[] }> {
    const plugins = this._handlers.rescanPlugins
      ? await this._handlers.rescanPlugins({
          ...(reload_plugin_id ? { reloadPluginId: reload_plugin_id } : {}),
          ...(remove_plugin_id ? { removePluginId: remove_plugin_id } : {}),
        })
      : this._handlers.listPlugins();
    return { plugins: [...plugins] };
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
      cached_usage: z.record(z.string(), z.unknown()).optional(),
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
    cached_usage: Record<string, unknown> | undefined,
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
      ...(cached_usage !== undefined ? { cachedUsage: cached_usage } : {}),
      signal: ctx.signal,
    });
    return { payload: res };
  }

  @mutates({
    description: "Run non-interactive sign-out for a plugin agent (CLI logout or live AAP logout).",
    input: {
      agent_id: z.string().min(1),
      expected_epoch: z.number().int().positive().nullable().optional(),
      program: z.string().nullable().optional(),
      env: z.record(z.string(), z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async sign_out_agent(
    agent_id: string,
    expected_epoch: number | null | undefined,
    program: string | null | undefined,
    env: Record<string, string> | undefined,
    settings: Record<string, unknown> | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    if (!this._handlers.signOutAgent) {
      return { payload: { ok: false, detail: `${agent_id} does not support sign-out` } };
    }
    try {
      const res = await this._handlers.signOutAgent(agent_id, {
        env: env ?? {},
        ...(program !== undefined ? { program } : {}),
        ...(settings !== undefined ? { settings } : {}),
        signal: ctx.signal,
      }, expected_epoch);
      return { payload: res };
    } catch (err) {
      serializeAapError(err);
    }
  }

  @mutates({
    description: "Notify the plugin of a completed authentication, installation or update.",
    input: {
      agent_id: z.string().min(1),
      operation: z.enum(["sign-in", "install", "update"]),
      platform: PlatformSchema,
      ok: z.boolean(),
      expected_epoch: z.number().int().positive().nullable(),
    },
    output: PluginPayloadOutputSchema,
  })
  async finish_agent_operation(
    agent_id: string, operation: "sign-in" | "install" | "update",
    platform: AgentPlatform, ok: boolean, expected_epoch: number | null,
  ) {
    return { payload: await this._handlers.finishAgentOperation?.(agent_id, operation, platform, ok, expected_epoch) ?? {} };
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
      plan_only: z.boolean().optional(),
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
    plan_only: boolean | undefined,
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
      ...(plan_only !== undefined ? { planOnly: plan_only } : {}),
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
      custom_launch: CustomAgentLaunchSchema.optional(),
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
    custom_launch: CustomAgentLaunchSpec | undefined,
    ctx: RpcContext,
  ): Promise<PluginStartAgentOutput> {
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
      ...(custom_launch !== undefined ? { customLaunch: custom_launch } : {}),
      signal: ctx.signal,
    });
    return {
      agent_id: res.agentId,
      protocol_version: res.protocolVersion,
      runtime_epoch: res.runtimeEpoch,
      supports_restart_check: res.supportsRestartCheck === true,
    };
  }

  @mutates({
    description: "Push live settings or session hint updates to a running plugin agent runtime.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      settings: z.record(z.string(), z.unknown()).optional(),
      hints_patch: RuntimeSessionHintsPatchSchema.optional(),
      expected_epoch: z.number().int().positive().optional(),
    },
    output: PluginUpdateAgentRuntimeOutputSchema,
  })
  async update_agent_runtime(
    agent_id: string,
    settings: Record<string, unknown> | undefined,
    hints_patch: RuntimeSessionHintsPatch | undefined,
    expected_epoch: number | undefined,
    _ctx: RpcContext,
  ): Promise<PluginUpdateAgentRuntimeOutput> {
    const res = await this._handlers.updateAgentRuntime({
      agentId: agent_id,
      ...(settings !== undefined ? { settings } : {}),
      ...(hints_patch !== undefined ? { hintsPatch: hints_patch } : {}),
      ...(expected_epoch !== undefined ? { expectedEpoch: expected_epoch } : {}),
    });
    return {
      restart_required: res.restartRequired,
      ...(res.activation ? { activation: res.activation } : {}),
      ...(res.activationByKey ? { activation_by_key: res.activationByKey } : {}),
    };
  }

  @query({
    description: "Check whether the current plugin handle confirms an automatic restart is safe.",
    input: { agent_id: z.string().min(1), runtime_epoch: z.number().int().positive() },
    output: z.object({ safe: z.boolean() }).meta({ id: "PluginCanRestartOutput" }),
  })
  async can_restart_agent(agent_id: string, runtime_epoch: number, _ctx: RpcContext): Promise<{ safe: boolean }> {
    return { safe: await this._handlers.canRestartAgent?.(agent_id, runtime_epoch) === true };
  }

  @mutates({
    description: "Stop a running plugin agent runtime and release its handle.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      expected_epoch: z.number().int().positive().optional(),
    },
    output: PluginHostOkOutputSchema,
  })
  async stop_agent(
    agent_id: string,
    expected_epoch: number | undefined,
    _ctx: RpcContext,
  ): Promise<{ ok: boolean }> {
    await this._handlers.stopAgent(agent_id, expected_epoch);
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
      expected_epoch: z.number().int().positive().nullable().optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async invoke_action(
    agent_id: string,
    action_id: string,
    input: Record<string, unknown> | undefined,
    env: Record<string, string> | undefined,
    settings: Record<string, unknown> | undefined,
    expected_epoch: number | null | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    const res = await this._handlers.invokeAction(
      agent_id,
      action_id,
      input ?? {},
      env ?? {},
      settings ?? {},
      ctx.signal,
      expected_epoch,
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
      expected_epoch: z.number().int().positive().nullable().optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async apply_config(
    agent_id: string,
    input: Record<string, unknown>,
    env: Record<string, string> | undefined,
    expected_epoch: number | null | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return {
      payload: await this._handlers.applyConfig(
        agent_id,
        input as unknown as AgentConfigApplyInput,
        env ?? {},
        expected_epoch,
      ),
    };
  }

  @mutates({
    description: "Restore a plugin agent's backed-up native configuration.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
      expected_epoch: z.number().int().positive().nullable().optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async restore_config(
    agent_id: string,
    env: Record<string, string> | undefined,
    expected_epoch: number | null | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.restoreConfig(agent_id, env ?? {}, expected_epoch) };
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
      expected_epoch: z.number().int().positive().nullable().optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async apply_mcp(
    agent_id: string,
    servers: Record<string, unknown>[],
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    expected_epoch: number | null | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return {
      payload: await this._handlers.applyMcp(
        agent_id,
        servers as unknown as readonly McpServerConfigEntry[],
        scope,
        cwd,
        env ?? {},
        expected_epoch,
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
      expected_epoch: z.number().int().positive().nullable().optional(),
    },
    output: PluginPayloadOutputSchema,
  })
  async remove_mcp(
    agent_id: string,
    server_id: string,
    scope: McpScopeKind,
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    expected_epoch: number | null | undefined,
    _ctx: RpcContext,
  ): Promise<{ payload: unknown }> {
    return { payload: await this._handlers.removeMcp(agent_id, server_id, scope, cwd, env ?? {}, expected_epoch) };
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
