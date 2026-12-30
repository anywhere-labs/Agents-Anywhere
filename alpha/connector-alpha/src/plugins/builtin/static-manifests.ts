/**
 * Zero-Cordis / zero-adapter static built-in Agent manifest projection.
 *
 * Used by cold-cache offline CLI (`offline-ops.ts`), test stub accessors (`hub-accessor.ts`),
 * and cold `HubCatalogRegistry` bootstrap BEFORE a live Plugin Host responds — without pulling
 * `cordis`, `@anywhere-labs/aap-adapter-*`, or any `*-plugin.ts` runtime into lightweight bundles.
 */

import { validateAgentMark, type AgentPluginManifest } from "../../plugin-sdk/index.js";
import { getAgentConfigDriver } from "../../runtime/agent-config/index.js";
import {
  AGENT_CATALOG,
  agentCanSignOut,
  baseArgsForAgent,
  type CatalogAgent,
} from "../../runtime/agents/agent-catalog.js";
import { supportsAgentUpdateCheck } from "../../runtime/agents/agent-updater.js";
import { DSH_RECONNECT_BACKOFF_MS } from "../../runtime/agents/dsh-bridge.js";
import { parseCatalogNpmCommand } from "../../runtime/agents/managed-npm.js";
import { ccSwitchAppOf, providerCapabilitiesForApp } from "../../runtime/agents/provider-formats.js";
import { usageAgentOf } from "../../runtime/agents/subscription-usage.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";
import {
  AGY_SETTINGS_SCHEMA,
  BUILTIN_AGENT_ALIASES,
  CODEX_SETTINGS_SCHEMA,
  STATIC_BUILTIN_SKILL_MANIFESTS,
  STATIC_SKILL_TARGETS,
} from "./static-skill-targets.js";

export {
  AGY_SETTINGS_SCHEMA,
  BUILTIN_AGENT_ALIASES,
  CODEX_SETTINGS_SCHEMA,
  STATIC_BUILTIN_SKILL_MANIFESTS,
  STATIC_SKILL_TARGETS,
};

export function manifestFromCatalogAgent(entry: CatalogAgent): AgentPluginManifest {
  const platforms = new Set<"macos" | "linux" | "windows">();
  for (const method of entry.install) {
    for (const p of method.platforms) platforms.add(p);
  }
  if (platforms.size === 0) {
    platforms.add("macos");
    platforms.add("linux");
    platforms.add("windows");
  }
  let npmPackageSpec: string | undefined;
  for (const method of entry.install) {
    if (method.id !== "npm") continue;
    const parsed = parseCatalogNpmCommand(method.command);
    if (parsed) {
      npmPackageSpec = parsed.packageSpec;
      break;
    }
  }
  const driver = getAgentConfigDriver(entry.id);
  const ccApp = ccSwitchAppOf(entry.id);
  const ccCaps = ccApp ? providerCapabilitiesForApp(ccApp) : undefined;
  const skillTargets = STATIC_SKILL_TARGETS[entry.id];
  const mark = BUILTIN_AGENT_MARKS[entry.id];
  const compiledMark = mark ? validateAgentMark(mark) : null;

  const aliases = BUILTIN_AGENT_ALIASES[entry.id];

  return {
    id: entry.id,
    name: entry.name,
    website: entry.website,
    protocol: entry.protocol,
    platforms: [...platforms],
    ...(aliases ? { aliases } : {}),
    ...(compiledMark ? { icon: compiledMark.mark, iconHash: compiledMark.hash } : {}),
    programs: entry.programs,
    ...(entry.serverPrograms ? { serverPrograms: entry.serverPrograms } : {}),
    ...(entry.folders ? { folders: entry.folders } : {}),
    baseArgs: baseArgsForAgent([entry], entry.id, null),
    ...(entry.adapter !== undefined ? { adapter: entry.adapter } : {}),
    ...(entry.programEnv !== undefined ? { programEnv: entry.programEnv } : {}),
    ...(entry.acpPreferredVersion !== undefined
      ? { acpPreferredVersion: entry.acpPreferredVersion }
      : {}),
    ...(entry.acpAllowNoSessionList ? { acpAllowNoSessionList: true } : {}),
    ...(entry.sessionTranscriptDirs?.length ? { sessionTranscriptDirs: entry.sessionTranscriptDirs } : {}),
    ...(entry.install.length > 0 ? { installMethods: entry.install } : {}),
    ...(npmPackageSpec ? { npmPackageSpec } : {}),
    ...(entry.login ? { loginArgs: entry.login } : {}),
    ...(entry.logout ? { logoutArgs: entry.logout } : {}),
    ...(entry.native === "codex" ? { defaultAutoTitle: true } : {}),
    ...(entry.scratchDirs ? { scratchDirs: entry.scratchDirs } : {}),
    ...(skillTargets
      ? { skillDirs: skillTargets.map((t) => t.dir), skillTargets }
      : entry.id === "dsh"
        ? { skillDirs: ["~/.dsh/skills"] }
        : {}),
    ...(entry.id === "antigravity"
      ? { settingsSchema: AGY_SETTINGS_SCHEMA }
      : entry.id === "codex"
        ? { settingsSchema: CODEX_SETTINGS_SCHEMA }
        : {}),
    lifecycleHints:
      entry.native === "dsh"
        ? {
            probeDependsOn: ["args", "env"],
            reprobeOnLaunchMiss: true,
            autoReconnect: { backoffMs: [...DSH_RECONNECT_BACKOFF_MS] },
          }
        : { probeDependsOn: ["command", "env"] },
    capabilities: {
      supportsArgs: entry.supportsArgs ?? true,
      supportsLogin: Boolean(entry.login?.length),
      supportsLogout: agentCanSignOut([entry], entry.id),
      supportsInstall: entry.install.length > 0,
      supportsUpdate: supportsAgentUpdateCheck(entry.id),
      supportsConfig: Boolean(driver),
      supportsModelConfig: driver?.capabilities.supportsModelConfig === true,
      supportsUsage: usageAgentOf(entry.id) !== undefined,
      ...(driver
        ? {
            supportedApiFormats: [...driver.capabilities.supportedFormats],
            defaultApiFormat: driver.capabilities.defaultFormat,
            supportsMultiModel: driver.capabilities.supportsMultiModel,
            requiresModel: driver.capabilities.requiresModel,
          }
        : {}),
      ...(ccApp ? { ccSwitchAppType: ccApp } : {}),
      ...(ccCaps ? { ccSwitchCompatible: ccCaps.ccSwitchCompatible } : {}),
    },
  };
}

let cachedStaticManifests: readonly AgentPluginManifest[] | null = null;
let cachedReservedBuiltinIds: ReadonlySet<string> | null = null;

/**
 * Synchronous, zero-Cordis snapshot of all 19 pre-installed built-in Agent manifests.
 * Used as a cold-cache fallback by offline CLI commands (`offline-ops.ts`) before a live
 * `PluginHost` has populated `cache.db`.
 */
export function getStaticBuiltinManifests(): readonly AgentPluginManifest[] {
  if (!cachedStaticManifests) {
    cachedStaticManifests = AGENT_CATALOG.map(manifestFromCatalogAgent);
  }
  return cachedStaticManifests;
}

/**
 * Reserved lowercase built-in Agent IDs and aliases derived from all 19 built-in manifests.
 * Injected into `AgentPlatformService` so third-party plugins cannot hijack built-in IDs or aliases
 * even when the corresponding built-in plugin is currently disabled.
 */
export function getReservedBuiltinAgentIds(): ReadonlySet<string> {
  if (!cachedReservedBuiltinIds) {
    const reserved = new Set<string>();
    for (const manifest of getStaticBuiltinManifests()) {
      reserved.add(manifest.id.trim().toLowerCase());
      for (const alias of manifest.aliases ?? []) {
        const norm = alias.trim().toLowerCase();
        if (norm) reserved.add(norm);
      }
    }
    cachedReservedBuiltinIds = reserved;
  }
  return cachedReservedBuiltinIds;
}
