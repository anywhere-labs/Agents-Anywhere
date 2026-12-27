/**
 * Pre-installed built-in Cordis plugin for DeepSeek Harness (`builtin-dsh`).
 *
 * Encapsulates `@agents-anywhere/dsh-agent-bridge` endpoint discovery, `DSH_AGENT_BRIDGE_HOME` /
 * `--home` argument resolution, cold-start timeout budgeting, `launchMode` -> `autoStart`
 * mapping, bounded reload reconnect policy, and DSH credential inspection.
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
import {
  DSH_RECONNECT_BACKOFF_MS,
  DshAgentAdapter,
  probeDshBridgeInstallation,
  resolveDshStartupTimeoutMs,
  resolveEffectiveDshBridgeHome,
} from "../../runtime/agents/dsh-bridge.js";
import { createExitChannel } from "../../runtime/agents/drivers/registry.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";
import { BUILTIN_AGENT_ALIASES } from "./static-skill-targets.js";

export function createBuiltinDshPlugin(): BuiltinPluginPackage {
  const catalogEntry = AGENT_CATALOG.find((a) => a.id === "dsh")!;
  const mark = BUILTIN_AGENT_MARKS.dsh!;

  const manifest: PluginPackageManifest = {
    id: "builtin-dsh",
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: "builtin:builtin-dsh",
    description: "Pre-installed native AAP plugin for DeepSeek Harness (dsh-agent-bridge)",
  };

  const plugin = defineAgentPlugin<void>(
    "builtin-dsh",
    (ctx: Context): AgentPluginDefinition => {
      const configFs = (ctx as Context & { configFs: ConfigUtilsPluginService }).configFs;
      const updateUtils = (ctx as Context & { updateUtils: UpdateUtilsPluginService }).updateUtils;
      const configDriver = configFs.createConfigFacet("dsh");
      const ops = updateUtils.createOpsFacet(catalogEntry);
      const auth = updateUtils.createAuthFacet(catalogEntry);

      return {
        manifest: {
          id: "dsh",
          name: catalogEntry.name,
          website: catalogEntry.website,
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
          aliases: BUILTIN_AGENT_ALIASES.dsh!,
          icon: mark,
          programs: catalogEntry.programs,
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs: [...(catalogEntry.args ?? [])],
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          skillDirs: ["~/.dsh/skills"],
          lifecycleHints: {
            probeDependsOn: ["args", "env"],
            reprobeOnLaunchMiss: true,
            autoReconnect: {
              backoffMs: [...DSH_RECONNECT_BACKOFF_MS],
            },
          },
          capabilities: {
            supportsArgs: true,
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
          const res = await probeDshBridgeInstallation({
            ...(probeCtx.args ? { args: probeCtx.args } : {}),
            env: probeCtx.env,
            platform: nodePlat,
          });
          return {
            installed: Boolean(res.path),
            program: res.path ?? null,
            version: res.version ?? null,
            detail: res.reason,
          };
        },
        async createRuntime(launchCtx) {
          const exit = createExitChannel();
          const autoStart = launchCtx.launchMode !== "background_reconnect";
          const adapter = await DshAgentAdapter.connect({
            agentId: launchCtx.agentId,
            agentTitle: launchCtx.title,
            ...(launchCtx.command?.trim() ? { command: launchCtx.command.trim() } : {}),
            args: launchCtx.args,
            defaultCwd: launchCtx.defaultCwd,
            env: launchCtx.env,
            autoStart,
            ...(launchCtx.signal ? { signal: launchCtx.signal } : {}),
            onStderr: launchCtx.onStderr,
            onExit: exit.fire,
          });
          if (launchCtx.signal?.aborted) {
            await adapter.close().catch(() => undefined);
            throw new AapError("cancelled", `agent ${launchCtx.agentId} startup was cancelled`);
          }
          return {
            handler: adapter,
            protocolVersion: null,
            close: () => adapter.close(),
            onExit: exit.onExit,
          };
        },
        ops,
        auth,
        ...(configDriver ? { configDriver } : {}),
        lifecycle: {
          reconnectPolicy: {
            enabled: true,
            initialDelayMs: DSH_RECONNECT_BACKOFF_MS[0]!,
            maxDelayMs: DSH_RECONNECT_BACKOFF_MS[DSH_RECONNECT_BACKOFF_MS.length - 1]!,
            maxAttempts: DSH_RECONNECT_BACKOFF_MS.length,
          },
          resolveStartupTimeoutMs(defaultMs, { env, args }) {
            const homeDir = resolveEffectiveDshBridgeHome({
              ...(args ? { args } : {}),
              env,
            });
            return resolveDshStartupTimeoutMs(homeDir, defaultMs, args);
          },
        },
      };
    },
    ["configFs", "updateUtils"],
  );

  return { manifest, icon: mark, plugin };
}
