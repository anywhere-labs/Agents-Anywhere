/**
 * Pre-installed built-in Cordis plugin for OpenCode (`builtin-opencode`).
 *
 * Production path (Plugin Host) for OpenCode: prefers the native OpenCode V2 HTTP+SSE adapter
 * (attach to a running service or spawn an isolated `opencode serve`), and falls back to the
 * ACP adapter (`opencode acp`) when the native transport cannot be established.
 *
 * Manifest fields mirror the generic ACP family entry for `opencode` so cold-cache static
 * manifests (`static-manifests.ts`) stay identical.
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
import { openCodeFallbackNotice } from "../../runtime/agents/drivers/opencode-driver.js";
import {
  OpenCodeAgentAdapter,
  type OpenCodeAgentAdapterOptions,
} from "../../runtime/agents/opencode/index.js";
import type { AcpRuntimePluginService } from "../support/acp-runtime-plugin.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";
import { STATIC_SKILL_TARGETS } from "./static-skill-targets.js";

export interface BuiltinOpenCodePluginDeps {
  /** Test seam: override the native OpenCode adapter connector. */
  readonly connectNative?: (options: OpenCodeAgentAdapterOptions) => Promise<OpenCodeAgentAdapter>;
}

export function createBuiltinOpenCodePlugin(
  deps: BuiltinOpenCodePluginDeps = {},
): BuiltinPluginPackage {
  const catalogEntry = AGENT_CATALOG.find((a) => a.id === "opencode")!;
  const mark = BUILTIN_AGENT_MARKS.opencode!;
  const skillTargets = STATIC_SKILL_TARGETS.opencode!;

  const manifest: PluginPackageManifest = {
    id: "builtin-opencode",
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: "builtin:builtin-opencode",
    description: "Pre-installed OpenCode plugin (native V2 HTTP+SSE with ACP fallback)",
  };

  const probeSpec = {
    programs: catalogEntry.programs,
    ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
  };
  const launchOpts = {
    programs: catalogEntry.programs,
    ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
    ...(catalogEntry.args ? { defaultArgs: catalogEntry.args } : {}),
    ...(catalogEntry.env ? { extraEnv: catalogEntry.env } : {}),
  };

  const plugin = defineAgentPlugin<void>(
    "builtin-opencode",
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
          icon: mark,
          programs: catalogEntry.programs,
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs: [...(catalogEntry.args ?? [])],
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          skillDirs: skillTargets.map((t) => t.dir),
          skillTargets,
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
        probe: (probeCtx) => acp.probe(probeSpec, probeCtx),
        async createRuntime(launchCtx) {
          const exit = createExitChannel();
          try {
            const adapter = await (deps.connectNative ?? OpenCodeAgentAdapter.connect)({
              agentId: launchCtx.agentId,
              agentTitle: launchCtx.title,
              ...(launchCtx.command?.trim() ? { command: launchCtx.command.trim() } : {}),
              defaultCwd: launchCtx.defaultCwd,
              env: launchCtx.env,
              onStderr: launchCtx.onStderr,
              ...(launchCtx.signal ? { signal: launchCtx.signal } : {}),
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
          } catch (err) {
            if (launchCtx.signal?.aborted || (err instanceof AapError && err.code === "cancelled")) {
              throw err;
            }
            launchCtx.onStderr(openCodeFallbackNotice(err));
            return acp.launch(launchCtx, launchOpts);
          }
        },
        ops,
        auth,
        ...(configDriver ? { configDriver } : {}),
      };
    },
    ["acpRuntime", "configFs", "updateUtils"],
  );

  return { manifest, icon: mark, plugin };
}
