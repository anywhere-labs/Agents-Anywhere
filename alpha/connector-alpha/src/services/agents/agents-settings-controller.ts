/**
 * `AgentsSettingsController`: agent info/settings projection, generic `settings_json` persistence,
 * manifest-driven `probeDependsOn` rescan invalidation, live `updateAgentRuntime` hot updates,
 * and custom agent CRUD.
 *
 * ZERO hardcoded Agent IDs — legacy wire fields delegate exclusively through
 * `src/services/legacy-agent-settings-compat.ts`.
 */

import { MeshCallError, type z } from "meshcall";

import { inheritedEnv } from "../../common/child-env.js";
import {
  DEFAULT_PROXY_CONFIG,
  proxyConfigToWire,
  validateProxyConfigInput,
  type ProxyConfig,
} from "../../common/network-proxy.js";
import { resolveScratchDir } from "../../common/paths.js";
import type { ProxySettingsInputSchema } from "../../common/proxy-schemas.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { AgyAppDataDir, AgyTransport, StateDb } from "../../storage/state-db.js";
import type { AgentConfigEngine } from "../../runtime/agent-config/index.js";
import {
  AGENT_ID_PATTERN,
  clearBadExecutableCache,
  findProgram,
  type AgentPlatform,
  type AgentScanEntry,
} from "../../runtime/agents/agent-catalog.js";
import type { CcSwitchApp, CcSwitchStore } from "../../runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import {
  mergeLegacySettingsPatch,
  projectLegacyWireSettings,
  validateLegacyAgentSettingsPatch,
} from "../legacy-agent-settings-compat.js";
import type { AgentsInstallJobsController } from "./agents-install-jobs.js";
import type { AgentsProviderController } from "./agents-provider-controller.js";
import type { AgentServiceHubAccessor } from "./hub-accessor.js";
import { invalid, toMeshError } from "./schemas.js";

function isAbsoluteOrHomeProgramPath(raw: string): boolean {
  if (raw.startsWith("/")) return true;
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) return true;
  if (/^[A-Za-z]:[\\/]/u.test(raw)) return true;
  if (raw.startsWith("\\\\")) return true;
  return false;
}

export interface AgentsSettingsControllerOptions {
  readonly hub: MultiAgentAapHub;
  readonly hubAccess: AgentServiceHubAccessor;
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly agentConfig?: AgentConfigEngine;
  readonly ccSwitch?: CcSwitchStore;
  readonly installJobs: AgentsInstallJobsController;
  readonly providers: AgentsProviderController;
  readonly platform: AgentPlatform;
  readonly invalidateUsage: (agentId: string) => void;
}

export class AgentsSettingsController {
  private readonly hub: MultiAgentAapHub;
  private readonly hubAccess: AgentServiceHubAccessor;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly installJobs: AgentsInstallJobsController;
  private readonly providers: AgentsProviderController;
  private readonly platform: AgentPlatform;
  private readonly invalidateUsage: (agentId: string) => void;

  constructor(options: AgentsSettingsControllerOptions) {
    this.hub = options.hub;
    this.hubAccess = options.hubAccess;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.installJobs = options.installJobs;
    this.providers = options.providers;
    this.platform = options.platform;
    this.invalidateUsage = options.invalidateUsage;
  }

  customAgent(agentId: string) {
    if (this.hubAccess.manifestOf(agentId) !== undefined) return null;
    return this.stateDb.getCustomAgent(agentId);
  }

  private isBuiltInCustomized(agentId: string): boolean {
    if (this.customAgent(agentId)) return false;
    const cfg = this.stateDb.getAgentConfig(agentId);
    if (!cfg) return false;
    const hasArgs = this.hubAccess.supportsArgs(agentId) && cfg.args !== null && cfg.args.length > 0;
    const hasEnv = cfg.env !== null && Object.keys(cfg.env).length > 0;
    const hasProxy =
      cfg.proxy != null &&
      (cfg.proxy.mode !== DEFAULT_PROXY_CONFIG.mode || cfg.proxy.url !== null || cfg.proxy.noProxy !== null);
    return cfg.command !== null || hasArgs || hasEnv || hasProxy;
  }

  infoOf(
    agentId: string,
    scan: readonly AgentScanEntry[],
    ccProviderIds?: Partial<Record<CcSwitchApp, string>>,
  ) {
    const runtime = this.hub.runtimeInfo(agentId);
    const entry = scan.find((e) => e.agent_id === agentId);
    const manifest = this.hubAccess.manifestOf(agentId);
    const ccApp = manifest?.capabilities?.ccSwitchAppType as CcSwitchApp | null | undefined;
    let currentProviderId: string | null = null;
    if (this.agentConfig) {
      currentProviderId =
        this.agentConfig.backups.getManagedState(agentId)?.profileId ??
        this.agentConfig.legacyCurrentId(agentId) ??
        null;
    } else if (ccApp && this.ccSwitch) {
      if (ccProviderIds !== undefined) {
        currentProviderId = ccProviderIds[ccApp] ?? null;
      } else {
        try {
          currentProviderId = this.ccSwitch.currentId(ccApp) ?? null;
        } catch {
          currentProviderId = null;
        }
      }
    }
    const installed = entry?.installed ?? false;
    const installJob = this.installJobs.getInstallJob(agentId, installed);
    const config = this.stateDb.getAgentConfig(agentId);
    const legacyWire = this.customAgent(agentId)
      ? { agy_app_data_dir: null }
      : projectLegacyWireSettings(agentId, manifest, config, this.hubAccess.effectiveAgentEnv(agentId));

    return {
      ...runtime,
      provider_id: currentProviderId,
      installed,
      program: entry?.program ?? null,
      missing: entry?.missing ?? null,
      version: entry?.version ?? null,
      website: entry?.website ?? null,
      login: entry?.login ?? null,
      install_methods: entry?.install_methods ?? [],
      ...(installJob ? { install_job: installJob } : {}),
      customized: this.isBuiltInCustomized(agentId),
      can_sign_out: installed && this.hubAccess.canSignOut(agentId),
      scratch_dirs: this.hubAccess.effectiveScratchDirs(agentId),
      default_scratch_dirs: this.hubAccess.defaultScratchDirs(agentId),
      ...legacyWire,
      usage_supported: this.hubAccess.supportsUsage(agentId),
      cc_switch_supported: this.providers.providerCapabilitiesFor(agentId) !== null,
    };
  }

  settingsOf(agentId: string) {
    const custom = this.customAgent(agentId);
    if (custom) {
      return {
        agent_id: agentId,
        kind: "custom" as const,
        name: custom.name,
        protocol: custom.protocol,
        enabled: custom.enabled,
        command: custom.command,
        args: custom.args,
        supports_args: true,
        base_args: [] as string[],
        env_keys: Object.keys(custom.env).sort(),
        scratch_dirs: this.hubAccess.effectiveScratchDirs(agentId),
        default_scratch_dirs: [],
        agy_app_data_dir: null,
        proxy: proxyConfigToWire(this.hubAccess.effectiveProxy(agentId)),
        updated_at: custom.updatedAt,
      };
    }
    const manifest = this.hubAccess.manifestOf(agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    const supportsArgs = this.hubAccess.supportsArgs(agentId);
    const legacyWire = projectLegacyWireSettings(
      agentId,
      manifest,
      config,
      this.hubAccess.effectiveAgentEnv(agentId),
    );
    return {
      agent_id: agentId,
      kind: "builtin" as const,
      name: manifest?.name ?? agentId,
      protocol: manifest?.protocol ?? ("acp" as const),
      enabled: config?.enabled ?? false,
      command: config?.command ?? null,
      args: supportsArgs ? (config?.args ?? null) : null,
      supports_args: supportsArgs,
      base_args: this.hubAccess.baseArgs(agentId),
      env_keys: Object.keys(config?.env ?? {}).sort(),
      scratch_dirs: this.hubAccess.effectiveScratchDirs(agentId),
      default_scratch_dirs: this.hubAccess.defaultScratchDirs(agentId),
      ...legacyWire,
      proxy: proxyConfigToWire(this.hubAccess.effectiveProxy(agentId)),
      updated_at: config?.updatedAt ?? null,
    };
  }

  async list(force: boolean) {
    const scan = await this.hub.scan(force);
    const ids = this.hubAccess.knownAgentIds();
    const ccApps = [
      ...new Set(
        ids
          .map((id) => this.hubAccess.manifestOf(id)?.capabilities?.ccSwitchAppType as CcSwitchApp | null | undefined)
          .filter((a): a is CcSwitchApp => Boolean(a)),
      ),
    ];
    let ccProviderIds: Partial<Record<CcSwitchApp, string>> = {};
    if (!this.agentConfig && this.ccSwitch && ccApps.length > 0) {
      try {
        ccProviderIds = this.ccSwitch.currentIds(ccApps);
      } catch {
        // Keep runtime values if CC Switch DB is temporarily unreadable.
      }
    }
    return { agents: ids.map((id) => this.infoOf(id, scan, ccProviderIds)) };
  }

  async updateSettings(input: {
    agent_id: string;
    name?: string | undefined;
    command?: string | null | undefined;
    args?: string[] | null | undefined;
    env_set?: Record<string, string> | undefined;
    env_remove?: string[] | undefined;
    restart_if_running?: boolean | undefined;
    scratch_dirs?: string[] | null | undefined;
    agy_app_data_dir?: AgyAppDataDir | null | undefined;
    auto_title?: boolean | null | undefined;
    proxy?: z.infer<typeof ProxySettingsInputSchema> | null | undefined;
    validate_command?: boolean | undefined;
    agy_transport?: AgyTransport | null | undefined;
    codex_desktop_bridge?: boolean | null | undefined;
  }) {
    const {
      agent_id,
      name,
      command,
      args,
      env_set,
      env_remove,
      restart_if_running,
      scratch_dirs,
      agy_app_data_dir,
      auto_title,
      proxy,
      validate_command,
      agy_transport,
      codex_desktop_bridge,
    } = input;

    const custom = this.customAgent(agent_id);
    const manifest = this.hubAccess.manifestOf(agent_id);

    let normalizedCommand: string | null | undefined = command;
    if (validate_command === true && typeof command === "string") {
      const trimmed = command.trim();
      if (!trimmed || !isAbsoluteOrHomeProgramPath(trimmed)) {
        throw invalid("Enter a full path starting with /, ~, or a Windows drive letter", "program_relative");
      }
      const nodePlat: NodeJS.Platform =
        this.platform === "windows" ? "win32" : this.platform === "macos" ? "darwin" : "linux";
      const resolved = findProgram([trimmed], { env: inheritedEnv(), platform: nodePlat });
      if (!resolved) {
        throw invalid(`No runnable program found at ${trimmed}`, "program_not_found");
      }
      normalizedCommand = resolved;
    }

    if (!this.hubAccess.supportsArgs(agent_id) && args !== undefined && args !== null && args.length > 0) {
      throw invalid(`${agent_id} does not support custom CLI arguments`, "args_unsupported");
    }

    validateLegacyAgentSettingsPatch(agent_id, manifest, {
      agy_app_data_dir,
      agy_transport,
      codex_desktop_bridge,
      auto_title,
    });

    let normalizedProxy: ProxyConfig | null | undefined = undefined;
    if (proxy !== undefined) {
      if (proxy === null) {
        normalizedProxy = null;
      } else {
        try {
          normalizedProxy = validateProxyConfigInput(proxy);
        } catch (err) {
          throw invalid(err instanceof Error ? err.message : "Invalid proxy settings", "invalid_proxy");
        }
      }
    }

    let normalizedScratchDirs: string[] | null | undefined = undefined;
    if (scratch_dirs !== undefined) {
      if (scratch_dirs === null) {
        normalizedScratchDirs = null;
      } else {
        const deduped: string[] = [];
        for (const raw of scratch_dirs) {
          if (!raw.trim()) continue;
          let resolved: string;
          try {
            resolved = resolveScratchDir(raw);
          } catch (err) {
            throw invalid(
              err instanceof Error ? err.message : "Invalid scratch directory",
              "scratch_dir_too_broad",
            );
          }
          if (!deduped.includes(resolved)) deduped.push(resolved);
        }
        normalizedScratchDirs = deduped;
      }
    }

    try {
      const touchesEnv = env_set !== undefined || env_remove !== undefined;
      const mergeEnv = (current: Record<string, string> | null | undefined): Record<string, string> => {
        const next = { ...(current ?? {}), ...(env_set ?? {}) };
        for (const key of env_remove ?? []) delete next[key];
        return next;
      };

      let runtimeSettingsDelta: Record<string, unknown> = {};
      if (custom) {
        if (normalizedCommand === null) throw invalid("a custom agent needs a command", "command_required");
        this.stateDb.upsertCustomAgent({
          agentId: custom.agentId,
          name: name ?? custom.name,
          protocol: custom.protocol,
          command: normalizedCommand ?? custom.command,
          args: args === undefined ? custom.args : (args ?? []),
          env: touchesEnv ? mergeEnv(custom.env) : custom.env,
          scratchDirs: normalizedScratchDirs === undefined ? custom.scratchDirs : (normalizedScratchDirs ?? []),
          ...(normalizedProxy !== undefined ? { proxy: normalizedProxy } : {}),
          enabled: custom.enabled,
        });
        if (normalizedProxy !== undefined && this.stateDb.getAgentConfig(agent_id)) {
          this.stateDb.upsertAgentConfig(agent_id, { proxy: normalizedProxy });
        }
      } else {
        const existing = this.stateDb.getAgentConfig(agent_id);
        const mergedLegacy = mergeLegacySettingsPatch(existing, {
          agy_app_data_dir,
          agy_transport,
          codex_desktop_bridge,
          auto_title,
        });
        runtimeSettingsDelta = mergedLegacy.runtimeSettingsDelta;
        this.stateDb.upsertAgentConfig(agent_id, {
          ...(normalizedCommand !== undefined ? { command: normalizedCommand } : {}),
          ...(args !== undefined ? { args } : {}),
          ...(touchesEnv ? { env: mergeEnv(existing?.env) } : {}),
          ...(normalizedScratchDirs !== undefined ? { scratchDirs: normalizedScratchDirs } : {}),
          ...(normalizedProxy !== undefined ? { proxy: normalizedProxy } : {}),
          ...mergedLegacy.settingsPatch,
        });
      }

      // Dynamic scan invalidation driven strictly by `manifest.lifecycleHints.probeDependsOn`.
      const probeDeps = new Set(manifest?.lifecycleHints?.probeDependsOn ?? ["command"]);
      const needsRescan =
        normalizedCommand !== undefined ||
        (probeDeps.has("args") && args !== undefined) ||
        (probeDeps.has("env") && touchesEnv) ||
        (probeDeps.has("settings") && Object.keys(runtimeSettingsDelta).length > 0);
      if (needsRescan) {
        clearBadExecutableCache();
        this.cacheDb.invalidateAgentsScan();
        this.installJobs.invalidateAgentUpdate(agent_id);
        if (validate_command === true) {
          await this.hub.scan(true).catch(() => undefined);
        }
      }
      if (normalizedScratchDirs !== undefined) {
        this.hub.pruneAutoScratchProjects();
      }

      const hasSettingsDelta = Object.keys(runtimeSettingsDelta).length > 0;
      const launchChanged =
        command !== undefined ||
        args !== undefined ||
        touchesEnv ||
        normalizedProxy !== undefined ||
        hasSettingsDelta;

      if (touchesEnv || normalizedProxy !== undefined) this.invalidateUsage(agent_id);

      const outcome = launchChanged
        ? await this.hub.onAgentSettingsChanged(agent_id, {
            restartIfRunning: restart_if_running === true,
            ...(hasSettingsDelta ? { settingsDelta: runtimeSettingsDelta } : {}),
          })
        : { restart_required: false, restarted: false };

      if (launchChanged || name !== undefined || normalizedScratchDirs !== undefined) {
        this.hub.notifyAgentChanged(agent_id);
      }
      return { settings: this.settingsOf(agent_id), ...outcome };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async addCustom(input: {
    agent_id: string;
    name: string;
    protocol: "acp" | "aap";
    command: string;
    args?: string[] | undefined;
    env?: Record<string, string> | undefined;
    enabled?: boolean | undefined;
    proxy?: z.infer<typeof ProxySettingsInputSchema> | null | undefined;
  }) {
    const { agent_id, name, protocol, command, args, env, enabled, proxy } = input;
    if (!AGENT_ID_PATTERN.test(agent_id)) {
      throw invalid("agent_id must be letters, digits, '_', '.' or '-' (no ':')", "invalid_agent_id");
    }
    if (this.hub.isKnownAgent(agent_id)) {
      throw new MeshCallError("failed_precondition", `An agent with id ${agent_id} already exists`, {
        retryable: false,
        details: { reason: "agent_exists", agent_id },
      });
    }
    let normalizedProxy: ProxyConfig | null = null;
    if (proxy !== undefined && proxy !== null) {
      try {
        normalizedProxy = validateProxyConfigInput(proxy);
      } catch (err) {
        throw invalid(err instanceof Error ? err.message : "Invalid proxy settings", "invalid_proxy");
      }
    }
    this.stateDb.upsertCustomAgent({
      agentId: agent_id,
      name,
      protocol,
      command,
      args: args ?? [],
      env: env ?? {},
      proxy: normalizedProxy,
      enabled: false,
    });
    this.cacheDb.invalidateAgentsScan();
    if (enabled) await this.hub.enableAgent(agent_id);
    const scan = await this.hub.scan(true);
    this.hub.notifyAgentChanged(agent_id);
    return this.infoOf(agent_id, scan);
  }

  async removeCustom(agentId: string) {
    if (!this.customAgent(agentId)) {
      if (this.hubAccess.manifestOf(agentId)) throw invalid("built-in agents cannot be removed", "builtin_agent");
      return { agent_id: agentId, removed: false };
    }
    await this.hub.dropRuntime(agentId);
    this.hub.purgeAgentSessions(agentId);
    const removed = this.stateDb.removeCustomAgent(agentId);
    await this.hub.onAgentSettingsChanged(agentId);
    if (removed) {
      this.hub.notifyAgentChanged(agentId);
    }
    return { agent_id: agentId, removed };
  }
}
