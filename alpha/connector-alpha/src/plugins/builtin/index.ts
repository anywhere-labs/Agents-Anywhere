import type { AgentPluginManifest, PluginSkillTarget } from "../../plugin-sdk/index.js";
import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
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
import { createBuiltinAcpPlugins } from "./acp-family.js";
import { AGY_SETTINGS_SCHEMA, createBuiltinAntigravityPlugin } from "./antigravity-plugin.js";
import { createBuiltinClaudePlugin } from "./claude-plugin.js";
import { CODEX_SETTINGS_SCHEMA, createBuiltinCodexPlugin } from "./codex-plugin.js";
import { createBuiltinDshPlugin } from "./dsh-plugin.js";
import { createBuiltinPiPlugin } from "./pi-plugin.js";
import { createBuiltinWorkBuddyPlugin } from "./workbuddy-plugin.js";

export * from "./agent-marks.js";
export * from "./acp-family.js";
export * from "./antigravity-plugin.js";
export * from "./claude-plugin.js";
export * from "./codex-plugin.js";
export * from "./dsh-plugin.js";
export * from "./pi-plugin.js";
export * from "./workbuddy-plugin.js";

/**
 * Returns all 19 pre-installed built-in Agent Cordis plugins
 * (6 native AAP/dual plugins: Claude, Codex, Antigravity, DSH, WorkBuddy, Pi + 13 ACP plugins).
 */
export function createDefaultBuiltinPlugins(): BuiltinPluginPackage[] {
  return [
    createBuiltinClaudePlugin(),
    createBuiltinCodexPlugin(),
    createBuiltinAntigravityPlugin(),
    createBuiltinDshPlugin(),
    createBuiltinWorkBuddyPlugin(),
    createBuiltinPiPlugin(),
    ...createBuiltinAcpPlugins(),
  ];
}

const STATIC_SKILL_TARGETS: Readonly<Record<string, readonly PluginSkillTarget[]>> = {
  claude: [
    {
      id: "claude",
      label: "Claude Code (~/.claude/skills)",
      dir: "~/.claude/skills",
      detectDir: "~/.claude",
    },
  ],
  codex: [
    {
      id: "codex",
      label: "Codex CLI (~/.codex/skills)",
      dir: "~/.codex/skills",
      detectDir: "~/.codex",
    },
  ],
  cursor: [
    {
      id: "cursor",
      label: "Cursor (~/.cursor/skills)",
      dir: "~/.cursor/skills",
      detectDir: "~/.cursor",
    },
  ],
  opencode: [
    {
      id: "opencode",
      label: "OpenCode (~/.config/opencode/skills)",
      dir: "~/.config/opencode/skills",
      detectDir: "~/.config/opencode",
    },
  ],
  antigravity: [
    {
      id: "gemini",
      label: "Gemini CLI & Antigravity (~/.gemini/skills)",
      dir: "~/.gemini/skills",
      detectDir: "~/.gemini",
    },
  ],
  qwen: [
    {
      id: "qwen",
      label: "Qwen Code (~/.qwen/skills)",
      dir: "~/.qwen/skills",
      detectDir: "~/.qwen",
    },
  ],
  workbuddy: [
    {
      id: "workbuddy",
      label: "WorkBuddy (~/.workbuddy/skills)",
      dir: "~/.workbuddy/skills",
      detectDir: "~/.workbuddy",
    },
  ],
  codebuddy: [
    {
      id: "codebuddy",
      label: "CodeBuddy (~/.codebuddy/skills)",
      dir: "~/.codebuddy/skills",
      detectDir: "~/.codebuddy",
    },
  ],
  pi: [
    {
      id: "pi",
      label: "Pi (~/.pi/agent/skills)",
      dir: "~/.pi/agent/skills",
      detectDir: "~/.pi/agent",
    },
  ],
  omp: [
    {
      id: "omp",
      label: "Oh My Pi (~/.omp/agent/skills)",
      dir: "~/.omp/agent/skills",
      detectDir: "~/.omp",
    },
  ],
  kimi: [
    {
      id: "kimi",
      label: "Kimi Code (~/.kimi-code/skills)",
      dir: "~/.kimi-code/skills",
      detectDir: "~/.kimi-code",
    },
  ],
  copilot: [
    {
      id: "copilot",
      label: "GitHub Copilot CLI (~/.copilot/skills)",
      dir: "~/.copilot/skills",
      detectDir: "~/.copilot",
    },
  ],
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

  return {
    id: entry.id,
    name: entry.name,
    website: entry.website,
    protocol: entry.protocol,
    platforms: [...platforms],
    ...(mark ? { icon: mark } : {}),
    programs: entry.programs,
    ...(entry.serverPrograms ? { serverPrograms: entry.serverPrograms } : {}),
    ...(entry.folders ? { folders: entry.folders } : {}),
    baseArgs: baseArgsForAgent([entry], entry.id, null),
    ...(entry.adapter !== undefined ? { adapter: entry.adapter } : {}),
    ...(entry.programEnv !== undefined ? { programEnv: entry.programEnv } : {}),
    ...(entry.acpPreferredVersion !== undefined
      ? { acpPreferredVersion: entry.acpPreferredVersion }
      : {}),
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

/**
 * Synchronous, zero-side-effect snapshot of all 19 pre-installed built-in Agent manifests.
 * Used as a cold-cache fallback by offline CLI commands (`offline-ops.ts`, `orches-skill.ts`)
 * before a live `PluginHost` has populated `cache.db`.
 */
export function getStaticBuiltinManifests(): readonly AgentPluginManifest[] {
  if (!cachedStaticManifests) {
    cachedStaticManifests = AGENT_CATALOG.map(manifestFromCatalogAgent);
  }
  return cachedStaticManifests;
}
