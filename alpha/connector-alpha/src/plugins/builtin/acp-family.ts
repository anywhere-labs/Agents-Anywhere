/**
 * Pre-installed built-in ACP Agent Cordis plugins (13 standard ACP agents).
 *
 * Every agent is packaged as an independent standard Cordis plugin injecting
 * `["agentPlatform", "acpRuntime", "configFs"]` — identical in structure and
 * lifecycle to a user-installed third-party ACP plugin.
 */

import type { Context } from "cordis";

import {
  defineAgentPlugin,
  PLUGIN_SDK_API_VERSION,
  type AgentPluginDefinition,
  type PluginPackageManifest,
  type PluginSkillTarget,
} from "../../plugin-sdk/index.js";
import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
import { AGENT_CATALOG, type CatalogAgent } from "../../runtime/agents/agent-catalog.js";
import type { AcpRuntimePluginService } from "../support/acp-runtime-plugin.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";
import { BUILTIN_AGENT_ALIASES } from "./static-skill-targets.js";

const SKILL_TARGETS_BY_AGENT: Readonly<Record<string, readonly PluginSkillTarget[]>> = {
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
  qwen: [
    {
      id: "qwen",
      label: "Qwen Code (~/.qwen/skills)",
      dir: "~/.qwen/skills",
      detectDir: "~/.qwen",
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

function buildAcpAgentPlugin(catalogEntry: CatalogAgent): BuiltinPluginPackage {
  const pluginId = `builtin-${catalogEntry.id}`;
  const mark = BUILTIN_AGENT_MARKS[catalogEntry.id];

  const manifest: PluginPackageManifest = {
    id: pluginId,
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: `builtin:${pluginId}`,
    description: `Pre-installed ACP plugin for ${catalogEntry.name}`,
  };

  const plugin = defineAgentPlugin<void>(
    pluginId,
    (ctx: Context): AgentPluginDefinition => {
      const acp = (ctx as Context & { acpRuntime: AcpRuntimePluginService }).acpRuntime;
      const configFs = (ctx as Context & { configFs: ConfigUtilsPluginService }).configFs;
      const updateUtils = (ctx as Context & { updateUtils: UpdateUtilsPluginService }).updateUtils;
      const configDriver = configFs.createConfigFacet(catalogEntry.id);
      const ops = updateUtils.createOpsFacet(catalogEntry);
      const auth = updateUtils.createAuthFacet(catalogEntry);

      const platforms = new Set<"macos" | "linux" | "windows">();
      for (const method of catalogEntry.install) {
        for (const p of method.platforms) platforms.add(p);
      }
      if (platforms.size === 0) {
        platforms.add("macos");
        platforms.add("linux");
        platforms.add("windows");
      }

      return {
        manifest: {
          id: catalogEntry.id,
          name: catalogEntry.name,
          website: catalogEntry.website,
          protocol: "acp",
          platforms: [...platforms],
          ...(BUILTIN_AGENT_ALIASES[catalogEntry.id] ? { aliases: BUILTIN_AGENT_ALIASES[catalogEntry.id] } : {}),
          ...(mark ? { icon: mark } : {}),
          programs: catalogEntry.programs,
          ...(catalogEntry.serverPrograms ? { serverPrograms: catalogEntry.serverPrograms } : {}),
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs:
            catalogEntry.adapter !== undefined
              ? ["-y", catalogEntry.adapter, ...(catalogEntry.args ?? [])]
              : [...(catalogEntry.args ?? [])],
          ...(catalogEntry.adapter !== undefined ? { adapter: catalogEntry.adapter } : {}),
          ...(catalogEntry.programEnv !== undefined ? { programEnv: catalogEntry.programEnv } : {}),
          ...(catalogEntry.acpPreferredVersion !== undefined
            ? { acpPreferredVersion: catalogEntry.acpPreferredVersion }
            : {}),
          ...(catalogEntry.acpAllowNoSessionList ? { acpAllowNoSessionList: true } : {}),
          ...(catalogEntry.sessionTranscriptDirs?.length
            ? { sessionTranscriptDirs: catalogEntry.sessionTranscriptDirs }
            : {}),
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          ...(SKILL_TARGETS_BY_AGENT[catalogEntry.id]
            ? {
                skillDirs: SKILL_TARGETS_BY_AGENT[catalogEntry.id]!.map((t) => t.dir),
                skillTargets: SKILL_TARGETS_BY_AGENT[catalogEntry.id],
              }
            : {}),
          lifecycleHints: {
            probeDependsOn: ["command", "env"],
          },
          capabilities: {
            supportsArgs: catalogEntry.supportsArgs ?? true,
            supportsLogin: Boolean(catalogEntry.login?.length),
            supportsLogout: Boolean(catalogEntry.logout?.length),
            supportsInstall: catalogEntry.install.length > 0,
            supportsUpdate: updateUtils.supportsUpdateCheck(catalogEntry.id),
            supportsConfig: Boolean(configDriver),
          },
        },
        probe: (probeCtx) =>
          acp.probe(
            {
              programs: catalogEntry.programs,
              ...(catalogEntry.serverPrograms ? { serverPrograms: catalogEntry.serverPrograms } : {}),
              ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
            },
            probeCtx,
          ),
        createRuntime: (launchCtx) =>
          acp.launch(launchCtx, {
            programs: catalogEntry.programs,
            ...(catalogEntry.serverPrograms ? { serverPrograms: catalogEntry.serverPrograms } : {}),
            ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
            ...(catalogEntry.args ? { defaultArgs: catalogEntry.args } : {}),
            ...(catalogEntry.adapter ? { adapter: catalogEntry.adapter } : {}),
            ...(catalogEntry.programEnv ? { programEnv: catalogEntry.programEnv } : {}),
            ...(catalogEntry.env ? { extraEnv: catalogEntry.env } : {}),
            ...(catalogEntry.acpPreferredVersion !== undefined
              ? { acpPreferredVersion: catalogEntry.acpPreferredVersion }
              : {}),
            ...(catalogEntry.acpAllowNoSessionList ? { acpAllowNoSessionList: true } : {}),
            ...(catalogEntry.sessionTranscriptDirs?.length
              ? { sessionTranscriptDirs: catalogEntry.sessionTranscriptDirs }
              : {}),
          }),
        ops,
        auth,
        ...(configDriver ? { configDriver } : {}),
      };
    },
    ["acpRuntime", "configFs", "updateUtils"],
  );

  return {
    manifest,
    ...(mark ? { icon: mark } : {}),
    plugin,
  };
}

/** All 13 pre-installed standard ACP built-in Cordis plugins. */
export function createBuiltinAcpPlugins(): BuiltinPluginPackage[] {
  return AGENT_CATALOG.filter((entry) => !entry.native && entry.protocol === "acp").map(
    buildAcpAgentPlugin,
  );
}
