/**
 * Pre-installed built-in Cordis plugin for Claude Code (`builtin-claude`).
 */

import type { Context } from "cordis";
import { AapError } from "@anywhere-labs/aap";
import { ClaudeAgentAdapter } from "@anywhere-labs/aap-adapter-claude";

import {
  defineAgentPlugin,
  PLUGIN_SDK_API_VERSION,
  type AgentPluginDefinition,
  type PluginPackageManifest,
} from "../../plugin-sdk/index.js";
import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
import {
  AGENT_CATALOG,
  defaultProbeBinary,
  findProgram,
  probeAgentVersion,
} from "../../runtime/agents/agent-catalog.js";
import { resolveClaudeExecutableForSpec } from "../../runtime/agents/drivers/registry.js";
import { createRestartCheck } from "../../runtime/agents/drivers/restart-check.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";
import { readSubscriptionUsage } from "../../runtime/agents/subscription-usage.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";
import { BUILTIN_AGENT_ALIASES } from "./static-skill-targets.js";

export function createBuiltinClaudePlugin(): BuiltinPluginPackage {
  const catalogEntry = AGENT_CATALOG.find((a) => a.id === "claude")!;
  const mark = BUILTIN_AGENT_MARKS.claude!;

  const manifest: PluginPackageManifest = {
    id: "builtin-claude",
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: "builtin:builtin-claude",
    description: "Pre-installed native AAP plugin for Claude Code",
  };

  const plugin = defineAgentPlugin<void>(
    "builtin-claude",
    (ctx: Context): AgentPluginDefinition => {
      const configFs = (ctx as Context & { configFs: ConfigUtilsPluginService }).configFs;
      const updateUtils = (ctx as Context & { updateUtils: UpdateUtilsPluginService }).updateUtils;
      const configDriver = configFs.createConfigFacet("claude");
      const ops = updateUtils.createOpsFacet(catalogEntry);
      const auth = updateUtils.createAuthFacet(catalogEntry);

      return {
        manifest: {
          id: "claude",
          name: catalogEntry.name,
          website: catalogEntry.website,
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
          aliases: BUILTIN_AGENT_ALIASES.claude!,
          icon: mark,
          programs: catalogEntry.programs,
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs: [],
          ...(catalogEntry.programEnv !== undefined ? { programEnv: catalogEntry.programEnv } : {}),
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          skillDirs: ["~/.claude/skills"],
          skillTargets: [
            {
              id: "claude",
              label: "Claude Code (~/.claude/skills)",
              dir: "~/.claude/skills",
              detectDir: "~/.claude",
            },
          ],
          lifecycleHints: {
            probeDependsOn: ["command", "env"],
          },
          capabilities: {
            supportsArgs: false,
            supportsLogin: Boolean(catalogEntry.login?.length),
            supportsLogout: Boolean(catalogEntry.logout?.length),
            supportsInstall: catalogEntry.install.length > 0,
            supportsUpdate: updateUtils.supportsUpdateCheck("claude"),
            supportsConfig: Boolean(configDriver),
            supportsUsage: true,
          },
        },
        async probe(probeCtx) {
          const folders = [...(catalogEntry.folders ?? []), ...managedToolsCatalogFolders(probeCtx.env)];
          if (probeCtx.customCommand?.trim()) {
            const nodePlat: NodeJS.Platform =
              probeCtx.platform === "windows"
                ? "win32"
                : probeCtx.platform === "macos"
                  ? "darwin"
                  : "linux";
            const found = findProgram([probeCtx.customCommand.trim()], {
              folders,
              env: probeCtx.env,
              platform: nodePlat,
            });
            if (!found) return { installed: false, program: null, version: null };
            const version = await probeAgentVersion(found, probeCtx.env).catch(() => null);
            return { installed: true, program: found, version };
          }
          const res = await defaultProbeBinary(catalogEntry.programs, {
            folders,
            env: probeCtx.env,
          });
          return {
            installed: Boolean(res.path),
            program: res.path ?? null,
            version: res.version ?? null,
          };
        },
        async createRuntime(launchCtx) {
          const claudeExecutable = resolveClaudeExecutableForSpec(
            { command: launchCtx.command ?? null, env: launchCtx.env },
            launchCtx.env,
          );
          if (!claudeExecutable) {
            throw new AapError(
              "not_found",
              "Claude Code CLI was not found on this device. Install Claude Code or configure its executable path in Agent settings.",
            );
          }
          const adapter = await ClaudeAgentAdapter.connect({
            agentId: launchCtx.agentId,
            agentTitle: launchCtx.title,
            claudeExecutable,
            defaultCwd: launchCtx.defaultCwd,
            env: launchCtx.env,
            onStderr: launchCtx.onStderr,
          });
          if (launchCtx.signal?.aborted) {
            await adapter.close().catch(() => undefined);
            throw new AapError("cancelled", `agent ${launchCtx.agentId} startup was cancelled`);
          }
          return {
            handler: adapter,
            canRestart: createRestartCheck(adapter.engine),
            protocolVersion: null,
            close: () => adapter.close(),
            onExit: () => () => undefined,
          };
        },
        ops,
        auth,
        ...(configDriver ? { configDriver } : {}),
        usage: {
          async readUsage({ env }) {
            const claudeDir = env.CLAUDE_CONFIG_DIR?.trim();
            const res = await readSubscriptionUsage("claude", {
              ...(claudeDir ? { claudeDir } : {}),
              env,
            });
            return {
              available: res.status === "ok",
              plan: res.plan ?? null,
              summary: res.error ?? null,
              windows: res.windows.map((w) => ({
                label: w.name,
                usedPercent: w.usedPercent,
                resetsAt: w.resetsAt ?? null,
              })),
              raw: res as unknown as Record<string, unknown>,
            };
          },
        },
      };
    },
    ["configFs", "updateUtils"],
  );

  return { manifest, icon: mark, plugin };
}
