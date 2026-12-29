/**
 * Pre-installed built-in Cordis plugin for WorkBuddy Desktop (`builtin-workbuddy`).
 *
 * Encapsulates `probeWorkBuddyInstallation`, native `WorkBuddyAgentAdapter` (`wbipc` +
 * encrypted WebSocket channel), and `readWorkBuddyAccountViaWbipc` auth inspection.
 */

import type { Context } from "cordis";
import { AapError } from "@anywhere-labs/aap";

import {
  defineAgentPlugin,
  PLUGIN_SDK_API_VERSION,
  type AgentPluginDefinition,
  type PluginPackageManifest,
} from "../../plugin-sdk/index.js";
import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
import { AGENT_CATALOG } from "../../runtime/agents/agent-catalog.js";
import { createExitChannel } from "../../runtime/agents/drivers/registry.js";
import {
  probeWorkBuddyInstallation,
  readWorkBuddyAccountViaWbipc,
  WorkBuddyAgentAdapter,
} from "../../runtime/agents/workbuddy/index.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";

export function createBuiltinWorkBuddyPlugin(): BuiltinPluginPackage {
  const catalogEntry = AGENT_CATALOG.find((a) => a.id === "workbuddy")!;
  const mark = BUILTIN_AGENT_MARKS.workbuddy!;

  const manifest: PluginPackageManifest = {
    id: "builtin-workbuddy",
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: "builtin:builtin-workbuddy",
    description: "Pre-installed native AAP plugin for WorkBuddy Desktop (wbipc)",
  };

  const plugin = defineAgentPlugin<void>(
    "builtin-workbuddy",
    (ctx: Context): AgentPluginDefinition => {
      const configFs = (ctx as Context & { configFs: ConfigUtilsPluginService }).configFs;
      const updateUtils = (ctx as Context & { updateUtils: UpdateUtilsPluginService }).updateUtils;
      const configDriver = configFs.createConfigFacet("workbuddy");
      const ops = updateUtils.createOpsFacet(catalogEntry);

      return {
        manifest: {
          id: "workbuddy",
          name: catalogEntry.name,
          website: catalogEntry.website,
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
          icon: mark,
          programs: catalogEntry.programs,
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs: [],
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          skillDirs: ["~/.workbuddy/skills"],
          skillTargets: [
            {
              id: "workbuddy",
              label: "WorkBuddy (~/.workbuddy/skills)",
              dir: "~/.workbuddy/skills",
              detectDir: "~/.workbuddy",
            },
          ],
          lifecycleHints: {
            probeDependsOn: ["command", "env"],
          },
          capabilities: {
            supportsArgs: false,
            supportsLogin: false,
            supportsLogout: false,
            supportsInstall: false,
            supportsUpdate: false,
            supportsConfig: Boolean(configDriver),
          },
        },
        async probe(probeCtx) {
          const nodePlat: NodeJS.Platform =
            probeCtx.platform === "windows"
              ? "win32"
              : probeCtx.platform === "macos"
                ? "darwin"
                : "linux";
          const res = await probeWorkBuddyInstallation({
            env: probeCtx.env,
            platform: nodePlat,
            ...(probeCtx.customCommand?.trim() ? { command: probeCtx.customCommand.trim() } : {}),
          });
          return {
            installed: Boolean(res.path),
            program: res.path ?? null,
            version: res.version ?? null,
            detail: res.running ? "running" : res.appPath ? "installed" : null,
          };
        },
        async createRuntime(launchCtx) {
          const exit = createExitChannel();
          const adapter = await WorkBuddyAgentAdapter.connect(
            {
              agentId: launchCtx.agentId,
              agentTitle: launchCtx.title,
              ...(launchCtx.command?.trim() ? { command: launchCtx.command.trim() } : {}),
              defaultCwd: launchCtx.defaultCwd,
              env: launchCtx.env,
              onStderr: launchCtx.onStderr,
              onExit: exit.fire,
            },
            launchCtx.signal,
          );
          if (launchCtx.signal?.aborted) {
            await adapter.close().catch(() => undefined);
            throw new AapError("cancelled", `agent ${launchCtx.agentId} startup was cancelled`);
          }
          return {
            handler: adapter,
            canRestart: adapter.canRestart,
            protocolVersion: null,
            close: () => adapter.close(),
            onExit: exit.onExit,
          };
        },
        ops,
        auth: {
          async checkStatus(authCtx) {
            if (authCtx.installed === false) {
              return {
                authenticated: false,
                status: "unknown",
                account: null,
                authMethod: null,
                canSignIn: false,
                canSignOut: false,
                detail: null,
              };
            }
            if (authCtx.activeProvider?.hasKey && !authCtx.activeProvider.official) {
              return {
                authenticated: true,
                status: "authenticated",
                account: authCtx.activeProvider.name.trim() || "API Key",
                authMethod: "provider",
                canSignIn: false,
                canSignOut: false,
                detail: null,
              };
            }
            const runtimeAuth = authCtx.runtimeDescriptor?.auth;
            if (runtimeAuth?.status === "authenticated" && runtimeAuth.account_label) {
              return {
                authenticated: true,
                status: "authenticated",
                account: runtimeAuth.account_label,
                authMethod: "workbuddy_desktop",
                canSignIn: false,
                canSignOut: false,
                detail: null,
              };
            }
            const wb = await readWorkBuddyAccountViaWbipc({
              env: authCtx.env,
              timeoutMs: 6_000,
              ...(authCtx.signal ? { signal: authCtx.signal } : {}),
            });
            if (wb.status === "authenticated") {
              return {
                authenticated: true,
                status: "authenticated",
                account: wb.accountLabel,
                authMethod: "workbuddy_desktop",
                canSignIn: false,
                canSignOut: false,
                detail: null,
              };
            }
            if (wb.status === "unauthenticated") {
              return {
                authenticated: false,
                status: "unauthenticated",
                account: null,
                authMethod: null,
                canSignIn: false,
                canSignOut: false,
                detail: wb.error,
              };
            }
            return {
              authenticated: false,
              status: "unknown",
              account: null,
              authMethod: null,
              canSignIn: false,
              canSignOut: false,
              detail: wb.error,
            };
          },
        },
        ...(configDriver ? { configDriver } : {}),
      };
    },
    ["configFs", "updateUtils"],
  );

  return { manifest, icon: mark, plugin };
}
