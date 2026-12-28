/**
 * Pre-installed built-in Cordis plugin for Pi Coding Agent (`builtin-pi`).
 */

import type { Context } from "cordis";
import { AapError } from "@anywhere-labs/aap";
import { PiAgentAdapter } from "@anywhere-labs/aap-adapter-pi";

import {
  defineAgentPlugin,
  PLUGIN_SDK_API_VERSION,
  type AgentPluginDefinition,
  type PluginPackageManifest,
} from "../../plugin-sdk/index.js";
import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
import { findExecutable } from "../../common/executable.js";
import {
  AGENT_CATALOG,
  defaultProbeBinary,
  findProgram,
  probeAgentVersion,
} from "../../runtime/agents/agent-catalog.js";
import { createExitChannel } from "../../runtime/agents/drivers/registry.js";
import { createRestartCheck } from "../../runtime/agents/drivers/restart-check.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";

export function createBuiltinPiPlugin(): BuiltinPluginPackage {
  const catalogEntry = AGENT_CATALOG.find((a) => a.id === "pi")!;
  const mark = BUILTIN_AGENT_MARKS.pi!;

  const manifest: PluginPackageManifest = {
    id: "builtin-pi",
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: "builtin:builtin-pi",
    description: "Pre-installed native AAP plugin for Pi Coding Agent",
  };

  const plugin = defineAgentPlugin<void>(
    "builtin-pi",
    (ctx: Context): AgentPluginDefinition => {
      const configFs = (ctx as Context & { configFs: ConfigUtilsPluginService }).configFs;
      const updateUtils = (ctx as Context & { updateUtils: UpdateUtilsPluginService }).updateUtils;
      const configDriver = configFs.createConfigFacet("pi");
      const ops = updateUtils.createOpsFacet(catalogEntry);
      const auth = updateUtils.createAuthFacet(catalogEntry);

      return {
        manifest: {
          id: "pi",
          name: catalogEntry.name,
          website: catalogEntry.website,
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
          icon: mark,
          programs: catalogEntry.programs,
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs: [...(catalogEntry.args ?? [])],
          ...(catalogEntry.programEnv !== undefined ? { programEnv: catalogEntry.programEnv } : {}),
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          skillDirs: ["~/.pi/agent/skills"],
          skillTargets: [
            {
              id: "pi",
              label: "Pi (~/.pi/agent/skills)",
              dir: "~/.pi/agent/skills",
              detectDir: "~/.pi/agent",
            },
          ],
          lifecycleHints: {
            probeDependsOn: ["command", "env"],
          },
          capabilities: {
            supportsArgs: true,
            supportsLogin: Boolean(catalogEntry.login?.length),
            supportsLogout: Boolean(catalogEntry.logout?.length),
            supportsInstall: catalogEntry.install.length > 0,
            supportsUpdate: updateUtils.supportsUpdateCheck("pi"),
            supportsConfig: Boolean(configDriver),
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
          const exit = createExitChannel();
          const folders = [
            "%PI_CODING_AGENT_DIR%/bin",
            "~/.pi/agent/bin",
            ...(catalogEntry.folders ?? []),
            ...managedToolsCatalogFolders(launchCtx.env),
          ];
          const explicitCmd = launchCtx.command?.trim();
          const piExecutable =
            launchCtx.env.PI_EXECUTABLE?.trim() ||
            (explicitCmd && explicitCmd !== "pi" ? explicitCmd : undefined) ||
            findExecutable(["pi"], {
              folders,
              env: launchCtx.env,
            }) ||
            "pi";

          const adapter = await PiAgentAdapter.connect({
            agentId: launchCtx.agentId,
            agentTitle: launchCtx.title,
            piExecutable,
            ...(launchCtx.args.length > 0 ? { piArgs: [...launchCtx.args] } : {}),
            defaultCwd: launchCtx.defaultCwd,
            env: launchCtx.env,
            ...(launchCtx.initialCatalog ? { initialCatalog: launchCtx.initialCatalog } : {}),
            shouldAutoTitle: (sessionId) => launchCtx.sessionHints?.shouldAutoTitle(sessionId) ?? false,
            onStderr: launchCtx.onStderr,
            onExit: exit.fire,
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
            onExit: exit.onExit,
          };
        },
        ops,
        auth,
        ...(configDriver ? { configDriver } : {}),
      };
    },
    ["configFs", "updateUtils"],
  );

  return { manifest, icon: mark, plugin };
}
