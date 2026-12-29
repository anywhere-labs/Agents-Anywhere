/**
 * Wire Zod schemas and bootstrap/event envelopes for the internal Connector Core <-> Plugin Host
 * MeshCall services (`aa.plugin.v1.Host` and `aa.plugin.v1.Runtime`).
 */

import { z } from "meshcall";

import { ACTIVATIONS, type ActivationResult, type Activation, type PluginSettingField } from "../plugin-sdk/index.js";
import { AAP_STREAM_METHODS, AAP_UNARY_METHODS } from "./aap-proxy.js";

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
    supports_restart_check: z.boolean().optional(),
    runtime_epoch: z.number().int().positive(),
  })
  .meta({ id: "PluginStartAgentOutput" });
export type PluginStartAgentOutput = z.infer<typeof PluginStartAgentOutputSchema>;

export const PluginUpdateAgentRuntimeOutputSchema = z
  .object({
    restart_required: z.boolean(),
    activation: z.enum(ACTIVATIONS).optional(),
    activation_by_key: z.record(z.string(), z.enum(ACTIVATIONS)).optional(),
  })
  .meta({ id: "PluginUpdateAgentRuntimeOutput" });

export type PluginUpdateAgentRuntimeOutput = z.infer<typeof PluginUpdateAgentRuntimeOutputSchema>;

export interface RuntimeSettingsResult extends ActivationResult {
  readonly restartRequired: boolean;
  readonly activationByKey?: Readonly<Record<string, Activation>>;
}

export function defaultSettingsResult(
  schema: readonly PluginSettingField[], patch: Readonly<Record<string, unknown>>, hookRan = false,
): RuntimeSettingsResult {
  const entries: [string, Activation][] = [];
  for (const field of schema) {
    if (!Object.hasOwn(patch, field.key)) continue;
    // Without a live hook an "applied" declaration cannot confirm a new effective value.
    // A legacy void hook leaves undeclared keys unknown and never requests a restart for them.
    if (field.activation === "applied" && !hookRan) continue;
    const activation = field.activation ?? (!hookRan && field.restartRequired !== false ? "restart" : undefined);
    if (activation) entries.push([field.key, activation]);
  }
  return {
    restartRequired: entries.some(([, activation]) => activation === "restart"),
    ...(entries.length ? { activationByKey: Object.fromEntries(entries) } : {}),
  };
}

export const PluginStartupTimeoutOutputSchema = z
  .object({
    timeout_ms: z.number().int().positive(),
  })
  .meta({ id: "PluginStartupTimeoutOutput" });

export const AgentLaunchModeSchema = z.enum(["interactive", "background_reconnect"]);

export const CustomAgentLaunchSchema = z
  .object({
    protocol: z.enum(["acp", "aap"]),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
  })
  .meta({ id: "CustomAgentLaunch" });

export interface CustomAgentLaunchSpec {
  readonly protocol: "acp" | "aap";
  readonly command: string;
  readonly args?: readonly string[];
}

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

export const AapUnaryMethodSchema = z.enum(AAP_UNARY_METHODS);
export const AapStreamMethodSchema = z.enum(AAP_STREAM_METHODS);
export const PlatformSchema = z.enum(["macos", "linux", "windows"]);
export const InstallMethodIdSchema = z.enum(["script", "npm", "brew", "winget", "uv"]);
export const McpScopeSchema = z.enum(["user", "project"]);

/** Bootstrap envelope sent once from Connector Core to the Plugin Host over stdin. */
export interface PluginHostBootstrapMessage {
  readonly v: 1;
  readonly runtime_epoch_base?: number;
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
