/**
 * `ConfigUtilsPluginService` (`"configFs"`): pre-installed support Cordis service
 * inside the isolated Agent Plugin Host providing atomic `0600` native configuration
 * drivers, backups, and model-gateway profile apply helpers.
 */

import { Context, Service } from "cordis";

import type { AgentConfigFacet } from "../../plugin-sdk/index.js";
import {
  AgentConfigEngine,
  getAgentConfigDriver,
} from "../../runtime/agent-config/index.js";

export interface ConfigUtilsPluginConfig {
  readonly dataDir: string;
}

export class ConfigUtilsPluginService extends Service {
  static readonly name = "configFs";
  static readonly inject = [] as const;

  private readonly _dataDir: string;

  constructor(ctx: Context, config: ConfigUtilsPluginConfig) {
    super(ctx, "configFs");
    this._dataDir = config.dataDir;
  }

  /**
   * Build a standard `AgentConfigFacet` backed by `AgentConfigEngine` and the agent's
   * native file driver (atomic 0600 writes + immutable first-takeover backup).
   */
  createConfigFacet(agentId: string): AgentConfigFacet | undefined {
    const driver = getAgentConfigDriver(agentId);
    if (!driver) return undefined;
    const supportedFormats = [...driver.capabilities.supportedFormats];

    const engineFor = (env: NodeJS.ProcessEnv) =>
      new AgentConfigEngine({
        dataDir: this._dataDir,
        env,
      });

    return {
      supportedFormats,
      inspect: async ({ env }) => engineFor(env).inspect(agentId),
      diff: async (input, { env }) => engineFor(env).diff(agentId, input),
      apply: async (input, { env }) => engineFor(env).apply(agentId, input),
      restore: async ({ env }) => engineFor(env).restore(agentId),
    };
  }
}

declare module "cordis" {
  interface Context {
    configFs: ConfigUtilsPluginService;
  }
}
