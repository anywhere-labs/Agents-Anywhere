/**
 * `ConfigUtilsPluginService` (`"configFs"`): pre-installed support Cordis service
 * inside the isolated Agent Plugin Host providing atomic `0600` native configuration
 * drivers, backups, provider-format / CC Switch capability metadata, and model-gateway
 * profile apply helpers.
 */

import { isDeepStrictEqual } from "node:util";

import { Context, Service } from "cordis";

import type { AgentConfigFacet } from "../../plugin-sdk/index.js";
import {
  AgentConfigEngine,
  getAgentConfigDriver,
} from "../../runtime/agent-config/index.js";
import {
  ccSwitchAppOf,
  providerCapabilitiesForApp,
  type CcSwitchApp,
  type ProviderAppCapabilities,
} from "../../runtime/agents/provider-formats.js";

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

  /** Return CC Switch `app_type` alias for `agentId` if applicable. */
  ccSwitchAppOf(agentId: string): CcSwitchApp | undefined {
    return ccSwitchAppOf(agentId);
  }

  /** Return canonical provider-format capabilities metadata for `agentId` if managed. */
  getProviderCapabilities(agentId: string): ProviderAppCapabilities | undefined {
    const app = ccSwitchAppOf(agentId);
    return app ? providerCapabilitiesForApp(app) : undefined;
  }

  /**
   * Build a standard `AgentConfigFacet` backed by `AgentConfigEngine` and the agent's
   * native file driver (atomic 0600 writes + immutable first-takeover backup + CC Switch metadata).
   */
  createConfigFacet(agentId: string): AgentConfigFacet | undefined {
    const driver = getAgentConfigDriver(agentId);
    if (!driver) return undefined;
    const supportedFormats = [...driver.capabilities.supportedFormats];
    const ccApp = ccSwitchAppOf(agentId);
    const ccCaps = ccApp ? providerCapabilitiesForApp(ccApp) : undefined;

    const engineFor = (env: NodeJS.ProcessEnv) =>
      new AgentConfigEngine({
        dataDir: this._dataDir,
        env,
      });

    return {
      supportedFormats,
      supportsModelConfig: driver.capabilities.supportsModelConfig,
      defaultFormat: driver.capabilities.defaultFormat,
      supportsMultiModel: driver.capabilities.supportsMultiModel,
      requiresModel: driver.capabilities.requiresModel,
      ccSwitchAppType: ccApp ?? null,
      ccSwitchCompatible: ccCaps?.ccSwitchCompatible ?? false,
      inspect: async ({ env }) => engineFor(env).inspect(agentId),
      diff: async (input, { env }) => engineFor(env).diff(agentId, input),
      async apply(input, { env }) {
        const engine = engineFor(env);
        const before = engine.activeLaunchEnv(agentId);
        const result = engine.apply(agentId, input);
        const changed = result.files_written.length > 0 || !isDeepStrictEqual(before, engine.activeLaunchEnv(agentId));
        return { ...result, activation: changed ? "restart" : "unchanged" };
      },
      async restore({ env }) {
        const engine = engineFor(env);
        const before = engine.activeLaunchEnv(agentId);
        const result = engine.restore(agentId);
        const changed = result.files_restored.length > 0 || !isDeepStrictEqual(before, engine.activeLaunchEnv(agentId));
        return { ...result, activation: changed ? "restart" : "unchanged" };
      },
    };
  }
}

declare module "cordis" {
  interface Context {
    configFs: ConfigUtilsPluginService;
  }
}
