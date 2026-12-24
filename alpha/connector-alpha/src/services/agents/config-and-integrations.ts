import { MeshCallError } from "meshcall";

import type {
  AgentConfigApplyInput,
  AgentConfigEngine,
  AgentModelSpec,
  ProfileEndpointInput,
} from "../../runtime/agent-config/index.js";
import { installAgySidecarPlugin, probeAgyNativeStatus } from "../../runtime/agents/agy-native-manager.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { StateDb } from "../../storage/state-db.js";
import { toMeshError } from "./schemas.js";

export interface AgentConfigControllerOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  agentConfig?: AgentConfigEngine;
  invalidateUsage: (agentId: string) => void;
}

/**
 * Handles first-party native `AgentConfigEngine` queries and mutations (inspection, local profiles, diff, apply, restore).
 */
export class AgentConfigController {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly invalidateUsage: (agentId: string) => void;

  constructor(options: AgentConfigControllerOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.agentConfig = options.agentConfig;
    this.invalidateUsage = options.invalidateUsage;
  }

  private requireEngine(): AgentConfigEngine {
    if (!this.agentConfig) {
      throw new MeshCallError(
        "failed_precondition",
        "Native agent configuration engine is not initialized on this host",
        { retryable: false, details: { reason: "agent_config_unavailable" } },
      );
    }
    return this.agentConfig;
  }

  private async notifyNativeConfigChanged(
    agentId: string,
    restartIfRunning: boolean,
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    const known = this.hub.knownAgentIds().includes(agentId);
    if (!known) return { restart_required: false, restarted: false };
    this.stateDb.deleteLastSessionConfig(agentId);
    this.invalidateUsage(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    const outcome = await this.hub.onAgentSettingsChanged(agentId, {
      restartIfRunning,
      force: true,
    });
    this.hub.notifyAgentChanged(agentId);
    return outcome;
  }

  async listAgentConfigs(agentIds: string[] | undefined) {
    const engine = this.requireEngine();
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const installedById = new Map(scan.map((entry) => [entry.agent_id, entry.installed]));
    const configs = engine.listConfigs(agentIds).map((cfg) => ({
      ...cfg,
      ...(installedById.has(cfg.agent_id) ? { installed: installedById.get(cfg.agent_id)! } : {}),
    }));
    return { configs };
  }

  async inspectAgentConfig(agentId: string) {
    const engine = this.requireEngine();
    try {
      const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
      const scanEntry = scan.find((e) => e.agent_id === agentId);
      const info = engine.inspect(agentId);
      return {
        ...info,
        ...(scanEntry ? { installed: scanEntry.installed } : {}),
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  listLocalProfiles() {
    const engine = this.requireEngine();
    return { profiles: engine.listLocalProfiles() };
  }

  upsertLocalProfile(input: {
    id?: string;
    name: string;
    default_api_key?: string | null;
    endpoints: ProfileEndpointInput[];
    models?: AgentModelSpec[];
  }) {
    const engine = this.requireEngine();
    try {
      return engine.upsertLocalProfile(input);
    } catch (err) {
      throw toMeshError(err);
    }
  }

  deleteLocalProfile(profileId: string) {
    const engine = this.requireEngine();
    try {
      const res = engine.deleteLocalProfile(profileId);
      return { profile_id: res.id ?? profileId, removed: res.removed };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  diffAgentConfig(agentId: string, applyInput: AgentConfigApplyInput) {
    const engine = this.requireEngine();
    try {
      return engine.diff(agentId, applyInput);
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async applyAgentConfig(agentId: string, applyInput: AgentConfigApplyInput, restartIfRunning: boolean | undefined) {
    const engine = this.requireEngine();
    try {
      const applied = engine.apply(agentId, applyInput);
      const outcome = await this.notifyNativeConfigChanged(applied.agent_id, restartIfRunning !== false);
      return {
        ...applied,
        ...outcome,
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async restoreAgentConfig(agentId: string, restartIfRunning: boolean | undefined) {
    const engine = this.requireEngine();
    try {
      if (agentId.trim().toLowerCase() === "all") {
        const items = engine.restoreAll();
        const enriched = [];
        let anyRestartRequired = false;
        let anyRestarted = false;
        for (const item of items) {
          const outcome = await this.notifyNativeConfigChanged(item.agent_id, restartIfRunning !== false);
          if (outcome.restart_required) anyRestartRequired = true;
          if (outcome.restarted) anyRestarted = true;
          enriched.push({ ...item, ...outcome });
        }
        return {
          agent_id: "all",
          restored: true,
          had_backup: enriched.some((r) => r.had_backup),
          files_restored: enriched.flatMap((r) => r.files_restored),
          inspection: null,
          results: enriched,
          restart_required: anyRestartRequired,
          restarted: anyRestarted,
        };
      }
      const res = engine.restore(agentId);
      const outcome = await this.notifyNativeConfigChanged(res.agent_id, restartIfRunning !== false);
      return {
        ...res,
        ...outcome,
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }
}

export interface AgentDesktopIntegrationsControllerOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  requireKnown: (agentId: string) => void;
}

/**
 * Handles experimental desktop integrations: Antigravity native Sidecar plugin & Codex local Go bridge.
 */
export class AgentDesktopIntegrationsController {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly requireKnown: (agentId: string) => void;

  constructor(options: AgentDesktopIntegrationsControllerOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.requireKnown = options.requireKnown;
  }

  private async agyCommandForProbe(): Promise<string> {
    const cfg = this.stateDb.getAgentConfig("antigravity");
    if (cfg?.command?.trim()) return cfg.command.trim();
    const scan = await this.hub.scan(false).catch(() => []);
    const found = scan.find((e) => e.agent_id === "antigravity")?.program;
    return found?.trim() || "agy";
  }

  async getStatus(agentId: string) {
    this.requireKnown(agentId);
    if (agentId === "antigravity") {
      const transport = this.hub.effectiveAgyTransport("antigravity") ?? "acp";
      const agyCommand = await this.agyCommandForProbe();
      const antigravity = await probeAgyNativeStatus({
        transport,
        agyCommand,
        env: this.hub.effectiveAgentEnv("antigravity"),
      });
      return { agent_id: agentId, antigravity, codex: null };
    }
    if (agentId === "codex") {
      const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
      const codex = await this.hub.getCodexBridgeManager().getStatus({
        enabled,
        env: this.hub.effectiveAgentEnv("codex"),
      });
      return { agent_id: agentId, antigravity: null, codex };
    }
    return { agent_id: agentId, antigravity: null, codex: null };
  }

  async installAgySidecar() {
    this.requireKnown("antigravity");
    const transport = this.hub.effectiveAgyTransport("antigravity") ?? "acp";
    const agyCommand = await this.agyCommandForProbe();
    try {
      return await installAgySidecarPlugin({
        transport,
        agyCommand,
        env: this.hub.effectiveAgentEnv("antigravity"),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async installCodexBridge() {
    this.requireKnown("codex");
    const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
    try {
      return await this.hub.getCodexBridgeManager().installService({
        enabled,
        env: this.hub.effectiveAgentEnv("codex"),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async uninstallCodexBridge() {
    this.requireKnown("codex");
    const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
    try {
      return await this.hub.getCodexBridgeManager().uninstallService({
        enabled,
        env: this.hub.effectiveAgentEnv("codex"),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  restoreCodexDesktopConfig() {
    this.requireKnown("codex");
    const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
    return this.hub.getCodexBridgeManager().restoreConfigAndUninstall({
      enabled,
      env: this.hub.effectiveAgentEnv("codex"),
    });
  }
}
