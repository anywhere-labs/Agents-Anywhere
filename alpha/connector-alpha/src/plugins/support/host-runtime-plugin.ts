/**
 * `HostRuntimePluginService` (`"hostRuntime"`): pre-installed support Cordis service inside
 * the isolated Agent Plugin Host exposing host-provided runtime binary hints (such as
 * `AA_BUNDLED_NODE_BIN`, `AA_NODE_BIN`, and `AA_CODEX_BRIDGE_BIN`) without leaking private
 * host env keys into arbitrary child Agent CLI environments.
 */

import { Context, Service } from "cordis";

import { resolveStandaloneNodeExecutable } from "../../runtime/agents/agy-native-manager.js";

export interface HostRuntimePluginConfig {
  readonly bundledNodeBin?: string | null;
  readonly nodeBin?: string | null;
  readonly codexBridgeBin?: string | null;
}

export class HostRuntimePluginService extends Service {
  static readonly name = "hostRuntime";
  static readonly inject = [] as const;

  private readonly _bundledNodeBin: string | null;
  private readonly _nodeBin: string | null;
  private readonly _codexBridgeBin: string | null;

  constructor(ctx: Context, config: HostRuntimePluginConfig = {}) {
    super(ctx, "hostRuntime");
    this._bundledNodeBin = config.bundledNodeBin?.trim() || null;
    this._nodeBin = config.nodeBin?.trim() || null;
    this._codexBridgeBin = config.codexBridgeBin?.trim() || null;
  }

  get bundledNodeBin(): string | null {
    return this._bundledNodeBin;
  }

  get nodeBin(): string | null {
    return this._nodeBin;
  }

  get codexBridgeBin(): string | null {
    return this._codexBridgeBin;
  }

  /**
   * Resolve a standalone Node.js executable for sidecar helpers (e.g. Antigravity Sidecar)
   * consulting `AA_NODE_BIN` / managed runtime / `PATH` / host-supplied `AA_BUNDLED_NODE_BIN`
   * without leaking `AA_BUNDLED_NODE_BIN` into child agent `env`.
   */
  resolveStandaloneNode(
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform = process.platform,
  ): string | null {
    const effectiveEnv =
      this._nodeBin && !env.AA_NODE_BIN
        ? { ...env, AA_NODE_BIN: this._nodeBin }
        : env;
    return resolveStandaloneNodeExecutable(effectiveEnv, platform, {
      bundledNodeBin: this._bundledNodeBin,
    });
  }
}

declare module "cordis" {
  interface Context {
    hostRuntime: HostRuntimePluginService;
  }
}
