/**
 * `AcpRuntimePluginService` (`"acpRuntime"`): pre-installed support Cordis service
 * inside the isolated Agent Plugin Host.
 *
 * Shared by all 13 built-in ACP Agent plugins and any third-party ACP plugin via
 * `inject: ["agentPlatform", "acpRuntime"]`.
 */

import { Context, Service } from "cordis";
import { AapError } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

import type {
  AgentHandle,
  AgentProbeContext,
  AgentProbeResult,
  AgentRuntimeLaunchContext,
} from "../../plugin-sdk/index.js";
import { withAcpSessionFreshness } from "../../runtime/agents/acp-session-freshness.js";
import {
  defaultProbeBinary,
  findProgram,
  mergeBuiltInArgs,
  probeAgentVersion,
  resolveCompanionExecutable,
} from "../../runtime/agents/agent-catalog.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";

function effectiveAcpFolders(
  folders: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): readonly string[] {
  return [...(folders ?? []), ...managedToolsCatalogFolders(env)];
}

export interface AcpProbeSpec {
  readonly programs: readonly string[];
  readonly serverPrograms?: readonly string[];
  readonly folders?: readonly string[];
}

export interface AcpLaunchOptions {
  readonly programs: readonly string[];
  readonly serverPrograms?: readonly string[];
  readonly folders?: readonly string[];
  readonly defaultArgs?: readonly string[];
  readonly adapter?: string;
  readonly programEnv?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly acpPreferredVersion?: 1 | 2;
  /** Allow ACP v1 agents that omit `sessionCapabilities.list` while still supporting `loadSession`. */
  readonly acpAllowNoSessionList?: boolean;
  /** Local transcript directories used to refresh timestamps / reload external edits without `session/list`. */
  readonly sessionTranscriptDirs?: readonly string[];
}

export class AcpRuntimePluginService extends Service {
  static readonly name = "acpRuntime";
  static readonly inject = [] as const;

  constructor(ctx: Context) {
    super(ctx, "acpRuntime");
  }

  async probe(spec: AcpProbeSpec, ctx: AgentProbeContext): Promise<AgentProbeResult> {
    const folders = effectiveAcpFolders(spec.folders, ctx.env);
    if (ctx.customCommand?.trim()) {
      const nodePlat: NodeJS.Platform =
        ctx.platform === "windows" ? "win32" : ctx.platform === "macos" ? "darwin" : "linux";
      const found = findProgram([ctx.customCommand.trim()], {
        folders,
        env: ctx.env,
        platform: nodePlat,
      });
      if (!found) {
        return { installed: false, program: null, version: null };
      }
      const version = await probeAgentVersion(found, ctx.env).catch(() => null);
      return { installed: true, program: found, version };
    }

    const res = await defaultProbeBinary(spec.programs, {
      folders,
      env: ctx.env,
    });
    if (!res.path) {
      return { installed: false, program: null, version: null };
    }
    return {
      installed: true,
      program: res.path,
      version: res.version ?? null,
    };
  }

  async launch(
    launchCtx: AgentRuntimeLaunchContext,
    opts: AcpLaunchOptions,
  ): Promise<AgentHandle> {
    const mergedEnv: NodeJS.ProcessEnv = {
      ...(opts.extraEnv ?? {}),
      ...launchCtx.env,
    };
    const folders = effectiveAcpFolders(opts.folders, mergedEnv);
    const explicitCmd = launchCtx.command?.trim();
    const detectedPrimary =
      explicitCmd ||
      findProgram(opts.programs, {
        folders,
        env: mergedEnv,
      }) ||
      opts.programs[0];

    let spawnCommand: string;
    let spawnArgs: string[];

    if (opts.adapter && !explicitCmd) {
      spawnCommand = process.platform === "win32" ? "npx.cmd" : "npx";
      spawnArgs = mergeBuiltInArgs(["-y", opts.adapter, ...(opts.defaultArgs ?? [])], launchCtx.args);
      if (opts.programEnv && detectedPrimary) {
        mergedEnv[opts.programEnv] = detectedPrimary;
      }
    } else if (opts.serverPrograms?.length && !explicitCmd) {
      const companionOptions: Parameters<typeof resolveCompanionExecutable>[1] = {
        ...(detectedPrimary ? { program: detectedPrimary } : {}),
        folders,
        env: mergedEnv,
      };
      const companion = resolveCompanionExecutable(opts.serverPrograms, companionOptions);
      spawnCommand = companion ?? detectedPrimary ?? opts.serverPrograms[0]!;
      spawnArgs = mergeBuiltInArgs(opts.defaultArgs ?? [], launchCtx.args);
    } else {
      if (!detectedPrimary) {
        throw new AapError(
          "not_found",
          `No executable found for ACP agent "${launchCtx.agentId}"`,
        );
      }
      spawnCommand = detectedPrimary;
      spawnArgs = mergeBuiltInArgs(opts.defaultArgs ?? [], launchCtx.args);
    }

    const rpc = AcpJsonRpcConnection.spawn(spawnCommand, spawnArgs, {
      cwd: launchCtx.defaultCwd,
      env: mergedEnv,
      onStderr: launchCtx.onStderr,
    });

    const onAbort = () => {
      void rpc.close().catch(() => undefined);
    };
    launchCtx.signal?.addEventListener("abort", onAbort, { once: true });

    let adapter: AcpAgentAdapter;
    try {
      adapter = await AcpAgentAdapter.connect(rpc, {
        agentId: launchCtx.agentId,
        agentTitle: launchCtx.title,
        defaultCwd: launchCtx.defaultCwd,
        preferredVersion: opts.acpPreferredVersion ?? "auto",
        strictHardGate: opts.acpAllowNoSessionList !== true,
        ...(launchCtx.initialCatalog ? { initialCatalog: launchCtx.initialCatalog } : {}),
      });
    } catch (err) {
      await rpc.close().catch(() => undefined);
      throw err;
    } finally {
      launchCtx.signal?.removeEventListener("abort", onAbort);
    }

    if (launchCtx.signal?.aborted) {
      await adapter.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${launchCtx.agentId} startup was cancelled`);
    }

    const handler = withAcpSessionFreshness(adapter, {
      ...(opts.sessionTranscriptDirs ? { transcriptDirs: opts.sessionTranscriptDirs } : {}),
    });
    return {
      handler,
      protocolVersion: adapter.negotiatedProtocolVersion,
      close: () => adapter.close(),
      onExit: (cb) => rpc.onClose(() => cb("the agent process exited")),
    };
  }
}

declare module "cordis" {
  interface Context {
    acpRuntime: AcpRuntimePluginService;
  }
}
