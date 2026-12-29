/**
 * Typed Core-side client for calling the isolated Agent Plugin Host's
 * `aa.plugin.v1.Runtime` service over `LocalRouterHost`.
 */

import type { AapHandler } from "@anywhere-labs/aap";
import type { Mesh } from "meshcall";

import { PLUGIN_RUNTIME_SERVICE } from "../host/local-router-host.js";
import { deserializeAapError } from "./aap-proxy.js";
import type {
  ActivationResult,
  AgentAuthCheckResult,
  AgentBeforeUpdateResult,
  AgentLaunchMode,
  AgentPluginManifest,
  AgentProbeContext,
  AgentProbeResult,
  AgentSignOutResult,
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
  createRemoteAapHandler,
  rehydrateEncodedAapError,
  type AapStreamMethod,
  type AapUnaryMethod,
  type RemoteAapHandlerOptions,
} from "./aap-proxy.js";
import type {
  CustomAgentLaunchSpec,
  PluginRuntimeHealthOutput,
  PluginStartAgentOutput,
  PluginUpdateAgentRuntimeOutput,
  PluginSummary,
} from "./schemas.js";

export class PluginRuntimeClient {
  private readonly manifestListeners = new Set<(manifest: AgentPluginManifest) => void>();

  onManifestChange(listener: (manifest: AgentPluginManifest) => void) {
    this.manifestListeners.add(listener);
    return () => { this.manifestListeners.delete(listener); };
  }

  notifyManifestChange(manifest: AgentPluginManifest) {
    for (const listener of this.manifestListeners) listener(manifest);
  }

  private readonly _getMesh: () => Mesh;
  private readonly _instanceId: string;

  constructor(getMesh: () => Mesh, instanceId: string) {
    this._getMesh = getMesh;
    this._instanceId = instanceId;
  }

  private _opts(timeoutMs?: number | null, signal?: AbortSignal) {
    return {
      instance: this._instanceId,
      ...(typeof timeoutMs === "number" && timeoutMs > 0 ? { timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    };
  }

  private async _call<TReq, TRes>(
    method: string,
    params: TReq,
    timeoutMs?: number | null,
    signal?: AbortSignal,
  ): Promise<TRes> {
    try {
      return await this._getMesh().unary<TReq, TRes>(
        PLUGIN_RUNTIME_SERVICE,
        method,
        params,
        this._opts(timeoutMs, signal),
      );
    } catch (err) {
      rehydrateEncodedAapError(err);
    }
  }

  async setBaseEnv(env: Record<string, string>, timeoutMs = 5_000): Promise<void> {
    await this._getMesh().unary<{ env: Record<string, string> }, { ok: boolean }>(
      PLUGIN_RUNTIME_SERVICE,
      "set_base_env",
      { env },
      this._opts(timeoutMs),
    );
  }

  async health(timeoutMs = 5_000): Promise<PluginRuntimeHealthOutput> {
    return this._getMesh().unary<Record<string, never>, PluginRuntimeHealthOutput>(
      PLUGIN_RUNTIME_SERVICE,
      "health",
      {},
      this._opts(timeoutMs),
    );
  }

  async listPlugins(timeoutMs = 5_000): Promise<PluginSummary[]> {
    const res = await this._getMesh().unary<Record<string, never>, { plugins: PluginSummary[] }>(
      PLUGIN_RUNTIME_SERVICE,
      "list_plugins",
      {},
      this._opts(timeoutMs),
    );
    return res.plugins;
  }

  async listCatalog(timeoutMs = 5_000): Promise<AgentPluginManifest[]> {
    const res = await this._getMesh().unary<Record<string, never>, { agents: AgentPluginManifest[] }>(
      PLUGIN_RUNTIME_SERVICE,
      "list_catalog",
      {},
      this._opts(timeoutMs),
    );
    return res.agents;
  }

  async enablePlugin(pluginId: string, timeoutMs = 15_000): Promise<PluginSummary> {
    return this._getMesh().unary<{ plugin_id: string }, PluginSummary>(
      PLUGIN_RUNTIME_SERVICE,
      "enable_plugin",
      { plugin_id: pluginId },
      this._opts(timeoutMs),
    );
  }

  async disablePlugin(pluginId: string, timeoutMs = 15_000): Promise<PluginSummary> {
    return this._getMesh().unary<{ plugin_id: string }, PluginSummary>(
      PLUGIN_RUNTIME_SERVICE,
      "disable_plugin",
      { plugin_id: pluginId },
      this._opts(timeoutMs),
    );
  }

  async reloadPlugin(pluginId: string, timeoutMs = 15_000): Promise<PluginSummary> {
    return this._getMesh().unary<{ plugin_id: string }, PluginSummary>(
      PLUGIN_RUNTIME_SERVICE,
      "reload_plugin",
      { plugin_id: pluginId },
      this._opts(timeoutMs),
    );
  }

  async rescanPlugins(
    opts: { reloadPluginId?: string; removePluginId?: string } = {},
    timeoutMs = 15_000,
  ): Promise<PluginSummary[]> {
    const res = await this._getMesh().unary<Record<string, unknown>, { plugins: PluginSummary[] }>(
      PLUGIN_RUNTIME_SERVICE,
      "rescan_plugins",
      {
        ...(opts.reloadPluginId ? { reload_plugin_id: opts.reloadPluginId } : {}),
        ...(opts.removePluginId ? { remove_plugin_id: opts.removePluginId } : {}),
      },
      this._opts(timeoutMs),
    );
    return res.plugins;
  }

  async probeAgent(agentId: string, ctx: AgentProbeContext, timeoutMs = 15_000): Promise<AgentProbeResult> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.env)) {
      if (v !== undefined) env[k] = v;
    }
    const res = await this._call<Record<string, unknown>, { payload: AgentProbeResult }>(
      "probe_agent",
      {
        agent_id: agentId,
        platform: ctx.platform,
        env,
        ...(ctx.customCommand !== undefined ? { custom_command: ctx.customCommand } : {}),
        ...(ctx.args !== undefined ? { args: [...ctx.args] } : {}),
        ...(ctx.settings !== undefined ? { settings: ctx.settings } : {}),
      },
      timeoutMs,
    );
    return res.payload;
  }

  async resolveStartupTimeout(
    agentId: string,
    defaultMs: number,
    opts: { args?: readonly string[]; env?: Record<string, string> } = {},
    timeoutMs = 5_000,
  ): Promise<number> {
    const res = await this._call<Record<string, unknown>, { timeout_ms: number }>(
      "resolve_startup_timeout",
      {
        agent_id: agentId,
        default_ms: defaultMs,
        ...(opts.args !== undefined ? { args: [...opts.args] } : {}),
        ...(opts.env !== undefined ? { env: opts.env } : {}),
      },
      timeoutMs,
    );
    return res.timeout_ms;
  }

  async checkAuthStatus(
    agentId: string,
    opts: {
      installed?: boolean;
      program?: string | null;
      env?: Record<string, string>;
      settings?: Record<string, unknown>;
      activeProvider?: { name: string; hasKey: boolean; official: boolean } | null;
      runtimeDescriptor?: Record<string, unknown>;
      cachedUsage?: Record<string, unknown>;
      signal?: AbortSignal;
    } = {},
    timeoutMs = 15_000,
  ): Promise<AgentAuthCheckResult> {
    const res = await this._call<Record<string, unknown>, { payload: AgentAuthCheckResult }>(
      "check_auth_status",
      {
        agent_id: agentId,
        ...(opts.installed !== undefined ? { installed: opts.installed } : {}),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
        ...(opts.activeProvider !== undefined ? { active_provider: opts.activeProvider } : {}),
        ...(opts.runtimeDescriptor !== undefined ? { runtime_descriptor: opts.runtimeDescriptor } : {}),
        ...(opts.cachedUsage !== undefined ? { cached_usage: opts.cachedUsage } : {}),
      },
      timeoutMs,
      opts.signal,
    );
    return res.payload;
  }

  async signOutAgent(
    agentId: string,
    opts: {
      expectedEpoch?: number | null;
      program?: string | null;
      env?: Record<string, string>;
      settings?: Record<string, unknown>;
      signal?: AbortSignal;
    } = {},
    timeoutMs = 20_000,
  ): Promise<AgentSignOutResult> {
    try {
      const res = await this._call<Record<string, unknown>, { payload: AgentSignOutResult }>(
        "sign_out_agent",
        {
          agent_id: agentId,
          expected_epoch: opts.expectedEpoch,
          ...(opts.program !== undefined ? { program: opts.program } : {}),
          ...(opts.env !== undefined ? { env: opts.env } : {}),
          ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
        },
        timeoutMs,
        opts.signal,
      );
      return res.payload;
    } catch (err) {
      deserializeAapError(err);
    }
  }

  async finishAgentOperation(
    agentId: string, operation: "sign-in" | "install" | "update",
    platform: AgentPlatform, ok: boolean, expectedEpoch: number | null,
  ): Promise<ActivationResult> {
    const res = await this._call<Record<string, unknown>, { payload: ActivationResult }>(
      "finish_agent_operation", { agent_id: agentId, operation, platform, ok, expected_epoch: expectedEpoch }, 20_000,
    );
    return res.payload;
  }

  async checkAgentUpdate(
    agentId: string,
    opts: {
      platform?: AgentPlatform;
      env?: Record<string, string>;
      program?: string | null;
      currentVersion?: string | null;
      availableMethods?: readonly { id: AgentInstallMethod["id"]; command: string; available: boolean }[];
      externalNpmAvailable?: boolean;
      planOnly?: boolean;
      settings?: Record<string, unknown>;
      signal?: AbortSignal;
    } = {},
    timeoutMs = 20_000,
  ): Promise<AgentUpdateCheckResult> {
    const res = await this._call<Record<string, unknown>, { payload: AgentUpdateCheckResult }>(
      "check_agent_update",
      {
        agent_id: agentId,
        ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.currentVersion !== undefined ? { current_version: opts.currentVersion } : {}),
        ...(opts.availableMethods !== undefined ? { available_methods: [...opts.availableMethods] } : {}),
        ...(opts.externalNpmAvailable !== undefined ? { external_npm_available: opts.externalNpmAvailable } : {}),
        ...(opts.planOnly !== undefined ? { plan_only: opts.planOnly } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
      },
      timeoutMs,
      opts.signal,
    );
    return res.payload;
  }

  async prepareAgentUpdate(
    agentId: string,
    opts: {
      platform?: AgentPlatform;
      env?: Record<string, string>;
      program?: string | null;
      settings?: Record<string, unknown>;
      execute?: boolean;
      signal?: AbortSignal;
    } = {},
    timeoutMs = 15_000,
  ): Promise<AgentBeforeUpdateResult> {
    const res = await this._call<Record<string, unknown>, { payload: AgentBeforeUpdateResult }>(
      "prepare_agent_update",
      {
        agent_id: agentId,
        ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
        ...(opts.execute !== undefined ? { execute: opts.execute } : {}),
      },
      timeoutMs,
      opts.signal,
    );
    return res.payload;
  }

  async startAgent(
    params: {
      agentId: string;
      title: string;
      defaultCwd: string;
      command?: string | null;
      args?: readonly string[];
      env?: Record<string, string>;
      settings?: Record<string, unknown>;
      launchMode?: AgentLaunchMode;
      initialCatalog?: InitialAgentCatalog;
      sessionHints?: RuntimeSessionHintsSnapshot;
      customLaunch?: CustomAgentLaunchSpec;
      signal?: AbortSignal;
    },
    timeoutMs: number | null = null,
  ): Promise<PluginStartAgentOutput> {
    return this._call<
      Record<string, unknown>,
      PluginStartAgentOutput
    >(
      "start_agent",
      {
        agent_id: params.agentId,
        title: params.title,
        default_cwd: params.defaultCwd,
        ...(params.command !== undefined ? { command: params.command } : {}),
        ...(params.args !== undefined ? { args: [...params.args] } : {}),
        ...(params.env !== undefined ? { env: params.env } : {}),
        ...(params.settings !== undefined ? { settings: params.settings } : {}),
        ...(params.launchMode !== undefined ? { launch_mode: params.launchMode } : {}),
        ...(params.initialCatalog !== undefined
          ? { initial_catalog: params.initialCatalog as unknown as Record<string, unknown> }
          : {}),
        ...(params.sessionHints !== undefined ? { session_hints: params.sessionHints } : {}),
        ...(params.customLaunch !== undefined ? { custom_launch: params.customLaunch } : {}),
      },
      timeoutMs,
      params.signal,
    );
  }

  async updateAgentRuntime(
    params: {
      agentId: string;
      expectedEpoch?: number;
      settings?: Record<string, unknown>;
      hintsPatch?: RuntimeSessionHintsPatch;
    },
    timeoutMs = 15_000,
  ): Promise<PluginUpdateAgentRuntimeOutput> {
    return this._call<Record<string, unknown>, PluginUpdateAgentRuntimeOutput>(
      "update_agent_runtime",
      {
        agent_id: params.agentId,
        ...(params.settings !== undefined ? { settings: params.settings } : {}),
        ...(params.expectedEpoch !== undefined ? { expected_epoch: params.expectedEpoch } : {}),
        ...(params.hintsPatch !== undefined ? { hints_patch: params.hintsPatch } : {}),
      },
      timeoutMs,
    );
  }

  async canRestartAgent(agentId: string, runtimeEpoch: number): Promise<boolean> {
    const result = await this._call<Record<string, unknown>, { safe: boolean }>(
      "can_restart_agent", { agent_id: agentId, runtime_epoch: runtimeEpoch }, 3000,
    );
    return result.safe;
  }

  async stopAgent(
    agentId: string,
    optsOrTimeout?: number | { expectedEpoch?: number; timeoutMs?: number },
  ): Promise<void> {
    const expectedEpoch = typeof optsOrTimeout === "object" ? optsOrTimeout?.expectedEpoch : undefined;
    const timeoutMs =
      typeof optsOrTimeout === "number" ? optsOrTimeout : (optsOrTimeout?.timeoutMs ?? 15_000);
    await this._call<{ agent_id: string; expected_epoch?: number }, { ok: boolean }>(
      "stop_agent",
      {
        agent_id: agentId,
        ...(expectedEpoch !== undefined ? { expected_epoch: expectedEpoch } : {}),
      },
      timeoutMs,
    );
  }

  async getAddonStatus(
    agentId: string,
    opts: { env?: Record<string, string>; settings?: Record<string, unknown> } = {},
    timeoutMs = 15_000,
  ): Promise<PluginAddonStatus | null> {
    const res = await this._call<Record<string, unknown>, { payload: PluginAddonStatus | null }>(
      "get_addon_status",
      { agent_id: agentId, ...(opts.env ? { env: opts.env } : {}), ...(opts.settings ? { settings: opts.settings } : {}) },
      timeoutMs,
    );
    return res.payload;
  }

  async invokeAction(
    agentId: string,
    actionId: string,
    opts: {
      input?: Record<string, unknown>;
      expectedEpoch?: number | null;
      env?: Record<string, string>;
      settings?: Record<string, unknown>;
      signal?: AbortSignal;
    } = {},
    timeoutMs = 60_000,
  ): Promise<PluginActionResult> {
    const res = await this._call<Record<string, unknown>, { payload: PluginActionResult }>(
      "invoke_action",
      {
        agent_id: agentId,
        action_id: actionId,
        ...(opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : {}),
        ...(opts.input ? { input: opts.input } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.settings ? { settings: opts.settings } : {}),
      },
      timeoutMs,
      opts.signal,
    );
    return res.payload;
  }

  async readUsage(
    agentId: string,
    opts: { env?: Record<string, string>; program?: string | null; refresh?: boolean } = {},
    timeoutMs = 50_000,
  ): Promise<AgentUsageSnapshot> {
    const res = await this._call<Record<string, unknown>, { payload: AgentUsageSnapshot }>(
      "read_usage",
      {
        agent_id: agentId,
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.refresh !== undefined ? { refresh: opts.refresh } : {}),
      },
      timeoutMs,
    );
    return res.payload;
  }

  async inspectConfig(agentId: string, env: Record<string, string> = {}): Promise<AgentConfigInspection> {
    const res = await this._call<Record<string, unknown>, { payload: AgentConfigInspection }>(
      "inspect_config",
      { agent_id: agentId, env },
    );
    return res.payload;
  }

  async diffConfig(
    agentId: string,
    input: AgentConfigApplyInput,
    env: Record<string, string> = {},
  ): Promise<AgentConfigDiffResult> {
    const res = await this._call<Record<string, unknown>, { payload: AgentConfigDiffResult }>(
      "diff_config",
      { agent_id: agentId, input: input as unknown as Record<string, unknown>, env },
    );
    return res.payload;
  }

  async applyConfig(
    agentId: string,
    input: AgentConfigApplyInput,
    env: Record<string, string> = {},
    expectedEpoch?: number | null,
  ): Promise<AgentConfigApplyResult & ActivationResult> {
    const res = await this._call<Record<string, unknown>, { payload: AgentConfigApplyResult & ActivationResult }>(
      "apply_config",
      { agent_id: agentId, input, env, expected_epoch: expectedEpoch },
    );
    return res.payload;
  }

  async restoreConfig(
    agentId: string, env: Record<string, string> = {}, expectedEpoch?: number | null,
  ): Promise<AgentConfigRestoreResult & ActivationResult> {
    const res = await this._call<Record<string, unknown>, { payload: AgentConfigRestoreResult & ActivationResult }>(
      "restore_config",
      { agent_id: agentId, env, expected_epoch: expectedEpoch },
    );
    return res.payload;
  }

  async listMcp(
    agentId: string,
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<readonly McpServerConfigEntry[]> {
    const res = await this._call<
      Record<string, unknown>,
      { payload: readonly McpServerConfigEntry[] }
    >(
      "list_mcp",
      { agent_id: agentId, scope, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.env ? { env: opts.env } : {}) },
    );
    return res.payload;
  }

  async diffMcp(
    agentId: string,
    servers: readonly McpServerConfigEntry[],
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<readonly McpConfigDiffEntry[]> {
    const res = await this._call<
      Record<string, unknown>,
      { payload: readonly McpConfigDiffEntry[] }
    >(
      "diff_mcp",
      {
        agent_id: agentId,
        servers: servers as unknown as Record<string, unknown>[],
        scope,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
    );
    return res.payload;
  }

  async applyMcp(
    agentId: string,
    servers: readonly McpServerConfigEntry[],
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string>; expectedEpoch?: number | null } = {},
  ): Promise<{ ok: boolean; changed: number } & ActivationResult> {
    const res = await this._call<
      Record<string, unknown>,
      { payload: { ok: boolean; changed: number } & ActivationResult }
    >(
      "apply_mcp",
      {
        agent_id: agentId,
        expected_epoch: opts.expectedEpoch,
        servers: servers as unknown as Record<string, unknown>[],
        scope,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
    );
    return res.payload;
  }

  async removeMcp(
    agentId: string,
    serverId: string,
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string>; expectedEpoch?: number | null } = {},
  ): Promise<{ ok: boolean } & ActivationResult> {
    const res = await this._call<Record<string, unknown>, { payload: { ok: boolean } & ActivationResult }>(
      "remove_mcp",
      {
        agent_id: agentId,
        server_id: serverId,
        expected_epoch: opts.expectedEpoch,
        scope,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
    );
    return res.payload;
  }

  /** Build a full `@anywhere-labs/aap` `AapHandler` proxying over `LocalRouterHost` to a live plugin agent. */
  createRemoteAapHandler(agentId: string, options: RemoteAapHandlerOptions = {}): AapHandler {
    return createRemoteAapHandler(
      {
        callUnary: async (
          id: string,
          method: AapUnaryMethod,
          params: Record<string, unknown>,
          signal?: AbortSignal,
          timeoutMs?: number | null,
        ) => {
          const effectiveTimeout = timeoutMs === undefined ? 60_000 : timeoutMs;
          const res = await this._getMesh().unary<Record<string, unknown>, { payload: unknown }>(
            PLUGIN_RUNTIME_SERVICE,
            "aap_call",
            { agent_id: id, method, params },
            this._opts(effectiveTimeout, signal),
          );
          return res.payload;
        },
        callStream: async function* (
          this: PluginRuntimeClient,
          id: string,
          method: AapStreamMethod,
          params: Record<string, unknown>,
          signal?: AbortSignal,
        ) {
          const stream = this._getMesh().serverStream<Record<string, unknown>, { event: unknown }>(
            PLUGIN_RUNTIME_SERVICE,
            "aap_stream",
            { agent_id: id, method, params },
            { instance: this._instanceId, ...(signal ? { signal } : {}) },
          );
          try {
            for await (const item of stream) {
              if (signal?.aborted) return;
              yield item.event;
            }
          } finally {
            await stream.cancel().catch(() => undefined);
          }
        }.bind(this),
      },
      agentId,
      options,
    );
  }
}
