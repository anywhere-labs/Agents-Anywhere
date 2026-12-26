/**
 * Private internal MeshCall contract between Connector Core (`local` user) and the
 * isolated Agent Plugin Host subprocess (`plugin_host` user) over `LocalRouterHost`.
 *
 * Wave P0 defines the minimal health, bidirectional ping, log forwarding, and plugin
 * registry inspection surface. Subsequent waves extend `aa.plugin.v1.Runtime` and
 * `aa.plugin.v1.Host` in lockstep (same repo, same version).
 */

import { mutates, query, service, z, type RpcContext } from "meshcall";

import { PLUGIN_HOST_SERVICE, PLUGIN_RUNTIME_SERVICE } from "../host/local-router-host.js";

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

/** Bootstrap envelope sent once from Connector Core to the Plugin Host over stdin. */
export interface PluginHostBootstrapMessage {
  readonly v: 1;
  readonly router_url: string;
  readonly username: string;
  readonly password: string;
  readonly instance_id: string;
  readonly safe_mode: boolean;
  readonly data_dir: string;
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
}

export interface PluginRuntimeHandlers {
  readonly instanceId: string;
  readonly safeMode: boolean;
  readonly startedAtMs: number;
  readonly listPlugins: () => readonly PluginSummary[];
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
}
