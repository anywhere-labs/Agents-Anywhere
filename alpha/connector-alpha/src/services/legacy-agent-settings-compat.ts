/**
 * Thin backward-compatibility adapter bridging legacy `aa.v3.Agents` wire fields
 * (`agy_app_data_dir`, `agy_transport`, `codex_desktop_bridge`, `auto_title`) and the 5 legacy
 * desktop integration RPCs onto generic plugin `settings_json` + `PluginRuntimeBridge`.
 */
import { MeshCallError } from "meshcall";
import type { PluginRuntimeBridge } from "../plugin-host/bridge.js";
import type { AgentPluginManifest } from "../plugin-sdk/index.js";
import type { AgentConfigRecord, AgyAppDataDir, AgyTransport } from "../storage/state-db.js";

export interface LegacyAgentSettingsPatch {
  readonly agy_app_data_dir?: AgyAppDataDir | null | undefined;
  readonly agy_transport?: AgyTransport | null | undefined;
  readonly codex_desktop_bridge?: boolean | null | undefined;
  readonly auto_title?: boolean | null | undefined;
}
export interface LegacyAgentSettingsWireFields {
  readonly agy_app_data_dir: AgyAppDataDir | null;
  readonly agy_transport?: AgyTransport;
  readonly codex_desktop_bridge?: boolean;
  readonly auto_title?: boolean;
}
const invalidCompat = (m: string, reason: string) =>
  new MeshCallError("invalid_argument", m, { retryable: false, details: { reason } });
const resolveTransportFromEnv = (env: NodeJS.ProcessEnv, v: unknown): AgyTransport =>
  v === "acp" || v === "native" ? v : env.AA_AGY_TRANSPORT?.trim().toLowerCase() === "native" ? "native" : "acp";

export function validateLegacyAgentSettingsPatch(
  agentId: string, manifest: AgentPluginManifest | undefined, patch: LegacyAgentSettingsPatch,
): void {
  if (patch.agy_app_data_dir != null && agentId !== "antigravity")
    throw invalidCompat(`${agentId} does not support agy_app_data_dir`, "agy_app_data_dir_unsupported");
  if (patch.agy_transport != null && agentId !== "antigravity")
    throw invalidCompat(`${agentId} does not support agy_transport`, "agy_transport_unsupported");
  if (patch.codex_desktop_bridge != null && agentId !== "codex")
    throw invalidCompat(`${agentId} does not support codex_desktop_bridge`, "codex_desktop_bridge_unsupported");
  if (patch.auto_title !== undefined && manifest?.defaultAutoTitle === undefined)
    throw invalidCompat(`${agentId} does not support auto_title`, "auto_title_unsupported");
}

export function buildEffectivePluginSettings(
  agentId: string, manifest: AgentPluginManifest | undefined, config: AgentConfigRecord | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(config?.settings ?? {}) };
  if (agentId === "antigravity") {
    if (config?.agyAppDataDir) out.agy_app_data_dir = config.agyAppDataDir;
    else if (out.agy_app_data_dir === undefined) out.agy_app_data_dir = "antigravity-cli";
    if (config?.agyTransport) out.agy_transport = config.agyTransport;
  }
  if (agentId === "codex") {
    if (config?.codexDesktopBridge != null) out.codex_desktop_bridge = config.codexDesktopBridge;
    else if (out.codex_desktop_bridge === undefined) out.codex_desktop_bridge = false;
  }
  if (manifest?.defaultAutoTitle !== undefined) {
    if (config?.autoTitle != null) out.auto_title = config.autoTitle;
    else if (out.auto_title === undefined) out.auto_title = manifest.defaultAutoTitle;
  }
  return out;
}

export function mergeLegacySettingsPatch(
  existing: AgentConfigRecord | null,
  patch: LegacyAgentSettingsPatch,
  genericSettings?: Readonly<Record<string, unknown>>,
) {
  const nextSettings: Record<string, unknown> = { ...(existing?.settings ?? {}) };
  const runtimeSettingsDelta: Record<string, unknown> = {};
  const setOrDelete = (key: string, value: unknown) => {
    if (value === undefined) return;
    if (value === null) delete nextSettings[key];
    else nextSettings[key] = value;
    runtimeSettingsDelta[key] = value;
  };
  setOrDelete("agy_app_data_dir", patch.agy_app_data_dir);
  setOrDelete("agy_transport", patch.agy_transport);
  setOrDelete("codex_desktop_bridge", patch.codex_desktop_bridge);
  setOrDelete("auto_title", patch.auto_title);
  const g = genericSettings ?? {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(g, k);
  const agyAppDataDir = patch.agy_app_data_dir !== undefined ? patch.agy_app_data_dir
    : has("agy_app_data_dir") ? (g.agy_app_data_dir === "antigravity" || g.agy_app_data_dir === "antigravity-cli" ? g.agy_app_data_dir : null) : undefined;
  const agyTransport = patch.agy_transport !== undefined ? patch.agy_transport
    : has("agy_transport") ? (g.agy_transport === "acp" || g.agy_transport === "native" ? g.agy_transport : null) : undefined;
  const codexDesktopBridge = patch.codex_desktop_bridge !== undefined ? patch.codex_desktop_bridge
    : has("codex_desktop_bridge") ? (typeof g.codex_desktop_bridge === "boolean" ? g.codex_desktop_bridge : null) : undefined;
  const autoTitle = patch.auto_title !== undefined ? patch.auto_title
    : has("auto_title") ? (typeof g.auto_title === "boolean" ? g.auto_title : null) : undefined;
  const settingsPatch: Partial<Omit<AgentConfigRecord, "agentId" | "updatedAt">> = {
    ...(agyAppDataDir !== undefined ? { agyAppDataDir } : {}),
    ...(agyTransport !== undefined ? { agyTransport } : {}),
    ...(codexDesktopBridge !== undefined ? { codexDesktopBridge } : {}),
    ...(autoTitle !== undefined ? { autoTitle } : {}),
    ...(Object.keys(runtimeSettingsDelta).length > 0 ? { settings: nextSettings } : {}),
  };
  return { settingsPatch, runtimeSettingsDelta, nextSettings };
}

export function projectLegacyWireSettings(
  agentId: string, manifest: AgentPluginManifest | undefined, config: AgentConfigRecord | null, env: NodeJS.ProcessEnv,
): LegacyAgentSettingsWireFields {
  const s = buildEffectivePluginSettings(agentId, manifest, config);
  const agyAppDataDir: AgyAppDataDir | null =
    agentId === "antigravity" ? (s.agy_app_data_dir === "antigravity" ? "antigravity" : "antigravity-cli") : null;
  const agyTransport = agentId === "antigravity" ? resolveTransportFromEnv(env, s.agy_transport) : undefined;
  const codexDesktopBridge = agentId === "codex" ? s.codex_desktop_bridge === true : undefined;
  const autoTitle = manifest?.defaultAutoTitle !== undefined
    ? (typeof s.auto_title === "boolean" ? s.auto_title : manifest.defaultAutoTitle) : undefined;
  return {
    agy_app_data_dir: agyAppDataDir,
    ...(agyTransport !== undefined ? { agy_transport: agyTransport } : {}),
    ...(codexDesktopBridge !== undefined ? { codex_desktop_bridge: codexDesktopBridge } : {}),
    ...(autoTitle !== undefined ? { auto_title: autoTitle } : {}),
  };
}

export function projectLegacyLaunchSpecFields(
  agentId: string, settings: Record<string, unknown>,
): { agyAppDataDir?: AgyAppDataDir; agyTransport?: AgyTransport; codexDesktopBridge?: boolean } {
  const dir: AgyAppDataDir | undefined = agentId === "antigravity" && (settings.agy_app_data_dir === "antigravity" || settings.agy_app_data_dir === "antigravity-cli") ? settings.agy_app_data_dir : undefined;
  const tr: AgyTransport | undefined = agentId === "antigravity" && (settings.agy_transport === "acp" || settings.agy_transport === "native") ? settings.agy_transport : undefined;
  const bridge = agentId === "codex" && settings.codex_desktop_bridge === true ? true : undefined;
  return { ...(dir ? { agyAppDataDir: dir } : {}), ...(tr ? { agyTransport: tr } : {}), ...(bridge ? { codexDesktopBridge: true } : {}) };
}

export function applyLegacyLiveSettingsToProcess(processHandle: { setCreateAppDataDir(dir: string): boolean }, settingsDelta: Record<string, unknown>): void {
  if (!Object.prototype.hasOwnProperty.call(settingsDelta, "agy_app_data_dir")) return;
  processHandle.setCreateAppDataDir(settingsDelta.agy_app_data_dir === "antigravity" ? "antigravity" : "antigravity-cli");
}

export interface LegacyIntegrationDispatchCtx {
  readonly bridge: PluginRuntimeBridge;
  readonly requireKnown: (agentId: string) => void;
  readonly getEnv: (agentId: string) => Record<string, string>;
  readonly getSettings: (agentId: string) => Record<string, unknown>;
}
export async function forwardLegacyDesktopStatus(ctx: LegacyIntegrationDispatchCtx, agentId: string) {
  if (agentId !== "antigravity" && agentId !== "codex") return { agent_id: agentId, antigravity: null, codex: null };
  const addon = await ctx.bridge.getAddonStatus(agentId, { env: ctx.getEnv(agentId), settings: ctx.getSettings(agentId) });
  return agentId === "antigravity" ? { agent_id: agentId, antigravity: addon?.raw ?? null, codex: null } : { agent_id: agentId, antigravity: null, codex: addon?.raw ?? null };
}
export async function forwardLegacyDesktopAction<T>(
  ctx: LegacyIntegrationDispatchCtx,
  kind: "install_agy_sidecar" | "install_codex_bridge" | "uninstall_codex_bridge" | "restore_codex_desktop_config",
): Promise<T> {
  const agentId = kind === "install_agy_sidecar" ? "antigravity" : "codex";
  ctx.requireKnown(agentId);
  return (await ctx.bridge.invokeAction(agentId, kind, { env: ctx.getEnv(agentId), settings: ctx.getSettings(agentId) })).data as T;
}
