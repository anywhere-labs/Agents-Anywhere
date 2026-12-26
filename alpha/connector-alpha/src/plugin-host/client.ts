/**
 * Typed Core-side client for calling the isolated Agent Plugin Host's
 * `aa.plugin.v1.Runtime` service over `LocalRouterHost`.
 */

import type { AapHandler } from "@anywhere-labs/aap";
import type { Mesh } from "meshcall";

import { PLUGIN_RUNTIME_SERVICE } from "../host/local-router-host.js";
import type {
  AgentLaunchMode,
  AgentPluginManifest,
  AgentProbeContext,
  AgentProbeResult,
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
import {
  createRemoteAapHandler,
  type AapStreamMethod,
  type AapUnaryMethod,
  type RemoteAapHandlerOptions,
} from "./aap-proxy.js";
import type {
  PluginRuntimeHealthOutput,
  PluginSummary,
} from "./protocol.js";

export class PluginRuntimeClient {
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

  async probeAgent(agentId: string, ctx: AgentProbeContext, timeoutMs = 15_000): Promise<AgentProbeResult> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.env)) {
      if (v !== undefined) env[k] = v;
    }
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: AgentProbeResult }>(
      PLUGIN_RUNTIME_SERVICE,
      "probe_agent",
      {
        agent_id: agentId,
        platform: ctx.platform,
        env,
        ...(ctx.customCommand !== undefined ? { custom_command: ctx.customCommand } : {}),
        ...(ctx.settings !== undefined ? { settings: ctx.settings } : {}),
      },
      this._opts(timeoutMs),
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
      signal?: AbortSignal;
    },
    timeoutMs: number | null = null,
  ): Promise<{ agent_id: string; protocol_version: 1 | 2 | null; runtime_epoch: number }> {
    return this._getMesh().unary<
      Record<string, unknown>,
      { agent_id: string; protocol_version: 1 | 2 | null; runtime_epoch: number }
    >(
      PLUGIN_RUNTIME_SERVICE,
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
      },
      this._opts(timeoutMs, params.signal),
    );
  }

  async updateAgentRuntime(
    params: {
      agentId: string;
      settings?: Record<string, unknown>;
      hintsPatch?: RuntimeSessionHintsPatch;
    },
    timeoutMs = 15_000,
  ): Promise<{ restart_required: boolean }> {
    return this._getMesh().unary<Record<string, unknown>, { restart_required: boolean }>(
      PLUGIN_RUNTIME_SERVICE,
      "update_agent_runtime",
      {
        agent_id: params.agentId,
        ...(params.settings !== undefined ? { settings: params.settings } : {}),
        ...(params.hintsPatch !== undefined ? { hints_patch: params.hintsPatch } : {}),
      },
      this._opts(timeoutMs),
    );
  }

  async stopAgent(agentId: string, timeoutMs = 15_000): Promise<void> {
    await this._getMesh().unary<{ agent_id: string }, { ok: boolean }>(
      PLUGIN_RUNTIME_SERVICE,
      "stop_agent",
      { agent_id: agentId },
      this._opts(timeoutMs),
    );
  }

  async getAddonStatus(
    agentId: string,
    opts: { env?: Record<string, string>; settings?: Record<string, unknown> } = {},
    timeoutMs = 15_000,
  ): Promise<PluginAddonStatus | null> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: PluginAddonStatus | null }>(
      PLUGIN_RUNTIME_SERVICE,
      "get_addon_status",
      { agent_id: agentId, ...(opts.env ? { env: opts.env } : {}), ...(opts.settings ? { settings: opts.settings } : {}) },
      this._opts(timeoutMs),
    );
    return res.payload;
  }

  async invokeAction(
    agentId: string,
    actionId: string,
    opts: {
      input?: Record<string, unknown>;
      env?: Record<string, string>;
      settings?: Record<string, unknown>;
      signal?: AbortSignal;
    } = {},
    timeoutMs = 60_000,
  ): Promise<PluginActionResult> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: PluginActionResult }>(
      PLUGIN_RUNTIME_SERVICE,
      "invoke_action",
      {
        agent_id: agentId,
        action_id: actionId,
        ...(opts.input ? { input: opts.input } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.settings ? { settings: opts.settings } : {}),
      },
      this._opts(timeoutMs, opts.signal),
    );
    return res.payload;
  }

  async readUsage(
    agentId: string,
    opts: { env?: Record<string, string>; program?: string | null; refresh?: boolean } = {},
    timeoutMs = 20_000,
  ): Promise<AgentUsageSnapshot> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: AgentUsageSnapshot }>(
      PLUGIN_RUNTIME_SERVICE,
      "read_usage",
      {
        agent_id: agentId,
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.refresh !== undefined ? { refresh: opts.refresh } : {}),
      },
      this._opts(timeoutMs),
    );
    return res.payload;
  }

  async inspectConfig(agentId: string, env: Record<string, string> = {}): Promise<AgentConfigInspection> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: AgentConfigInspection }>(
      PLUGIN_RUNTIME_SERVICE,
      "inspect_config",
      { agent_id: agentId, env },
      this._opts(),
    );
    return res.payload;
  }

  async diffConfig(
    agentId: string,
    input: AgentConfigApplyInput,
    env: Record<string, string> = {},
  ): Promise<AgentConfigDiffResult> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: AgentConfigDiffResult }>(
      PLUGIN_RUNTIME_SERVICE,
      "diff_config",
      { agent_id: agentId, input: input as unknown as Record<string, unknown>, env },
      this._opts(),
    );
    return res.payload;
  }

  async applyConfig(
    agentId: string,
    input: AgentConfigApplyInput,
    env: Record<string, string> = {},
  ): Promise<AgentConfigApplyResult> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: AgentConfigApplyResult }>(
      PLUGIN_RUNTIME_SERVICE,
      "apply_config",
      { agent_id: agentId, input: input as unknown as Record<string, unknown>, env },
      this._opts(),
    );
    return res.payload;
  }

  async restoreConfig(agentId: string, env: Record<string, string> = {}): Promise<AgentConfigRestoreResult> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: AgentConfigRestoreResult }>(
      PLUGIN_RUNTIME_SERVICE,
      "restore_config",
      { agent_id: agentId, env },
      this._opts(),
    );
    return res.payload;
  }

  async listMcp(
    agentId: string,
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<readonly McpServerConfigEntry[]> {
    const res = await this._getMesh().unary<
      Record<string, unknown>,
      { payload: readonly McpServerConfigEntry[] }
    >(
      PLUGIN_RUNTIME_SERVICE,
      "list_mcp",
      { agent_id: agentId, scope, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.env ? { env: opts.env } : {}) },
      this._opts(),
    );
    return res.payload;
  }

  async diffMcp(
    agentId: string,
    servers: readonly McpServerConfigEntry[],
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<readonly McpConfigDiffEntry[]> {
    const res = await this._getMesh().unary<
      Record<string, unknown>,
      { payload: readonly McpConfigDiffEntry[] }
    >(
      PLUGIN_RUNTIME_SERVICE,
      "diff_mcp",
      {
        agent_id: agentId,
        servers: servers as unknown as Record<string, unknown>[],
        scope,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
      this._opts(),
    );
    return res.payload;
  }

  async applyMcp(
    agentId: string,
    servers: readonly McpServerConfigEntry[],
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<{ ok: boolean; changed: number }> {
    const res = await this._getMesh().unary<
      Record<string, unknown>,
      { payload: { ok: boolean; changed: number } }
    >(
      PLUGIN_RUNTIME_SERVICE,
      "apply_mcp",
      {
        agent_id: agentId,
        servers: servers as unknown as Record<string, unknown>[],
        scope,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
      this._opts(),
    );
    return res.payload;
  }

  async removeMcp(
    agentId: string,
    serverId: string,
    scope: McpScopeKind,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<{ ok: boolean }> {
    const res = await this._getMesh().unary<Record<string, unknown>, { payload: { ok: boolean } }>(
      PLUGIN_RUNTIME_SERVICE,
      "remove_mcp",
      {
        agent_id: agentId,
        server_id: serverId,
        scope,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
      this._opts(),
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
