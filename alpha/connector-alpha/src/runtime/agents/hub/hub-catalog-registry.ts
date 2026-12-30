/**
 * `HubCatalogRegistry`: manifest-driven Agent inventory, 30s SWR scan coordinator,
 * `custom_agents` merger, and launch-spec / settings resolver for `MultiAgentAapHub`.
 *
 * Consumes dynamic `AgentPluginManifest`s from `PluginRuntimeBridge` (zero hardcoded Agent IDs
 * or direct `AGENT_CATALOG` dependency in production), persists lightweight manifest snapshots
 * into `CacheDb.plugin_manifests` for offline CLI commands, and delegates installation probing
 * through `pluginBridge.probeAgent(...)`.
 */

import { createHash } from "node:crypto";
import os from "node:os";

import { inheritedEnv } from "../../../common/child-env.js";
import { findExecutable } from "../../../common/executable.js";
import { DEFAULT_PROXY_CONFIG, type ProxyConfig } from "../../../common/network-proxy.js";
import { resolveScratchDir } from "../../../common/paths.js";
import type { PluginRuntimeBridge } from "../../../plugin-host/bridge.js";
import type { AgentPluginManifest } from "../../../plugin-sdk/index.js";
import {
  getStaticBuiltinManifests,
  manifestFromCatalogAgent,
} from "../../../plugins/builtin/static-manifests.js";
import {
  buildEffectivePluginSettings,
  projectLegacyLaunchSpecFields,
} from "../../../services/legacy-agent-settings-compat.js";
import type { CacheDb } from "../../../storage/cache-db.js";
import type { AgentConfigRecord, CustomAgentRecord, StateDb } from "../../../storage/state-db.js";
import type { AgentConfigEngine } from "../../agent-config/index.js";
import type { TelemetrySink } from "../../telemetry/telemetry-reporter.js";
import {
  defaultProbeBinary,
  findProgram,
  mergeBuiltInArgs,
  resolveAgentLaunchSpec,
  scanAgents,
  type AgentInstallMethod,
  type AgentLaunchResolution,
  type AgentLaunchSpec,
  type AgentPlatform,
  type AgentProtocol,
  type AgentScanEntry,
  type CatalogAgent,
  type ProbeBinary,
  type ProbeTool,
} from "../agent-catalog.js";
import type { CcSwitchStore } from "../cc-switch.js";
import {
  managedToolsCatalogFolders,
} from "../managed-npm.js";

const SCAN_CACHE_TTL_MS = 30_000;

export interface HubCatalogRegistryOptions {
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly getBridge: () => PluginRuntimeBridge;
  readonly hasLiveBridge: boolean;
  /** Optional synthetic catalog passed exclusively by unit tests. */
  readonly explicitCatalog?: readonly CatalogAgent[];
  readonly agentConfig?: AgentConfigEngine;
  readonly ccSwitch?: CcSwitchStore;
  readonly probeBinary?: ProbeBinary;
  readonly probeTool?: ProbeTool;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: AgentPlatform;
  readonly now: () => number;
  readonly telemetry?: TelemetrySink;
}

export interface ResolvedHubLaunchPlan {
  readonly ok: true;
  readonly agentId: string;
  readonly name: string;
  readonly protocol: AgentProtocol;
  readonly isCustom: boolean;
  readonly command: string | null;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly settings: Record<string, unknown>;
  readonly fingerprint: string;
  readonly customLaunch?: {
    readonly protocol: "acp" | "aap";
    readonly command: string;
    readonly args: readonly string[];
  };
  /** Legacy `AgentLaunchSpec` populated for `AgentProcess` fingerprinting & custom host driver tests. */
  readonly legacySpec: AgentLaunchSpec;
}

export type HubLaunchPlanResult =
  | ResolvedHubLaunchPlan
  | { readonly ok: false; readonly error: string };

function currentPlatform(): AgentPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function nodePlatformOf(platform: AgentPlatform): NodeJS.Platform {
  if (platform === "windows") return "win32";
  if (platform === "macos") return "darwin";
  return "linux";
}

function hashLaunchFingerprint(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

function envToRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export class HubCatalogRegistry {
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly getBridge: () => PluginRuntimeBridge;
  private readonly hasLiveBridge: boolean;
  private readonly explicitCatalog: readonly CatalogAgent[] | undefined;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly probeBinary: ProbeBinary | undefined;
  private readonly probeTool: ProbeTool | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly platform: AgentPlatform;
  private readonly now: () => number;
  private readonly telemetry: TelemetrySink | undefined;

  private readonly manifestsById = new Map<string, AgentPluginManifest>();
  private manifestOrder: string[] = [];
  private lastScan: AgentScanEntry[] | null = null;
  private scanInFlight: Promise<AgentScanEntry[]> | null = null;
  private catalogRefreshInFlight: Promise<void> | null = null;

  constructor(options: HubCatalogRegistryOptions) {
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.getBridge = options.getBridge;
    this.hasLiveBridge = options.hasLiveBridge;
    this.explicitCatalog = options.explicitCatalog;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.probeBinary = options.probeBinary;
    this.probeTool = options.probeTool;
    this.env = options.env;
    this.platform = options.platform ?? currentPlatform();
    this.now = options.now;
    this.telemetry = options.telemetry;

    // Seed synchronously so sync getters (`knownAgentIds`, `isKnownAgent`, `agentName`) are valid immediately.
    if (this.explicitCatalog) {
      this.setManifests(this.explicitCatalog.map(manifestFromCatalogAgent), false);
    } else {
      const cached = this.cacheDb.getPluginManifests<AgentPluginManifest>();
      if (cached.length > 0) {
        this.setManifests(cached, false);
      } else {
        this.setManifests(getStaticBuiltinManifests(), false);
      }
    }
  }

  private setManifests(manifests: readonly AgentPluginManifest[], persistToCache: boolean): void {
    this.manifestsById.clear();
    this.manifestOrder = [];
    for (const m of manifests) {
      const id = m.id.trim().toLowerCase();
      if (!id || this.manifestsById.has(id)) continue;
      this.manifestsById.set(id, { ...m, id });
      this.manifestOrder.push(id);
    }
    if (persistToCache && this.manifestOrder.length > 0 && !this.explicitCatalog) {
      try {
        this.cacheDb.setPluginManifests(this.listManifests());
      } catch {
        // Best-effort cache write (ignore if cacheDb is closed during teardown).
      }
    }
  }

  /** Pull the latest dynamic catalog from the live Plugin Host and persist snapshot to `cache.db`. */
  async refreshCatalog(): Promise<void> {
    if (this.explicitCatalog && !this.hasLiveBridge) return;
    if (this.catalogRefreshInFlight) return this.catalogRefreshInFlight;
    const run = (async () => {
      try {
        const bridge = this.getBridge();
        await bridge.ready;
        const manifests = await bridge.listCatalog();
        if (manifests.length > 0 || this.manifestOrder.length > 0) {
          this.setManifests(manifests, true);
        }
      } catch {
        // Retain seeded/cached manifests if Worker is temporarily restarting.
      }
    })().finally(() => {
      if (this.catalogRefreshInFlight === run) this.catalogRefreshInFlight = null;
    });
    this.catalogRefreshInFlight = run;
    return run;
  }

  listManifests(): AgentPluginManifest[] {
    return this.manifestOrder
      .map((id) => this.manifestsById.get(id))
      .filter((m): m is AgentPluginManifest => m !== undefined);
  }

  manifestOf(agentId: string): AgentPluginManifest | undefined {
    return this.manifestsById.get(agentId);
  }

  customAgent(agentId: string): CustomAgentRecord | null {
    // Registered plugin manifests take precedence if a legacy custom_agents row collides.
    if (this.manifestsById.has(agentId)) return null;
    return this.stateDb.getCustomAgent(agentId);
  }

  customAgents(): CustomAgentRecord[] {
    return this.stateDb.listCustomAgents().filter((a) => !this.manifestsById.has(a.agentId));
  }

  knownAgentIds(): string[] {
    return [...this.manifestOrder, ...this.customAgents().map((a) => a.agentId)];
  }

  isKnownAgent(agentId: string): boolean {
    return this.manifestsById.has(agentId) || this.customAgent(agentId) !== null;
  }

  isEnabled(agentId: string): boolean {
    const custom = this.customAgent(agentId);
    if (custom) return custom.enabled;
    return this.stateDb.getAgentConfig(agentId)?.enabled === true;
  }

  enabledAgentIds(): string[] {
    return this.knownAgentIds().filter((id) => this.isEnabled(id));
  }

  agentName(agentId: string): string {
    return this.customAgent(agentId)?.name ?? this.manifestsById.get(agentId)?.name ?? agentId;
  }

  agentProtocol(agentId: string): AgentProtocol {
    return this.customAgent(agentId)?.protocol ?? this.manifestsById.get(agentId)?.protocol ?? "acp";
  }

  supportsArgs(agentId: string): boolean {
    if (this.customAgent(agentId)) return true;
    return this.manifestsById.get(agentId)?.capabilities?.supportsArgs ?? true;
  }

  baseArgs(agentId: string): string[] {
    if (this.customAgent(agentId)) return [];
    return [...(this.manifestsById.get(agentId)?.baseArgs ?? [])];
  }

  canSignOut(agentId: string): boolean {
    if (this.customAgent(agentId)) return false;
    const m = this.manifestsById.get(agentId);
    return Boolean(m?.capabilities?.supportsLogout || (m?.logoutArgs?.length ?? 0) > 0);
  }

  supportsUsage(agentId: string): boolean {
    if (this.customAgent(agentId)) return false;
    return this.manifestsById.get(agentId)?.capabilities?.supportsUsage === true;
  }

  defaultScratchDirs(agentId: string, homeDir: string = os.homedir()): string[] {
    if (this.customAgent(agentId)) return [];
    const dirs = this.manifestsById.get(agentId)?.scratchDirs ?? [];
    const out: string[] = [];
    for (const raw of dirs) {
      try {
        const resolved = resolveScratchDir(raw, homeDir);
        if (!out.includes(resolved)) out.push(resolved);
      } catch {
        // ignore invalid entries
      }
    }
    return out;
  }

  effectiveScratchDirs(agentId: string): string[] {
    const custom = this.customAgent(agentId);
    if (custom) return [...custom.scratchDirs];
    const config = this.stateDb.getAgentConfig(agentId);
    if (config && config.scratchDirs !== null) return [...config.scratchDirs];
    return this.defaultScratchDirs(agentId);
  }

  sessionTranscriptDirs(agentId: string): readonly string[] | undefined {
    const dirs = this.manifestsById.get(agentId)?.sessionTranscriptDirs;
    return dirs && dirs.length > 0 ? dirs : undefined;
  }

  /** False for ACP agents that do not advertise `session/list` (their list result cannot imply deletion). */
  hasAuthoritativeSessionList(agentId: string): boolean {
    return this.manifestsById.get(agentId)?.acpAllowNoSessionList !== true;
  }

  effectiveAutoTitle(agentId: string): boolean | undefined {
    const manifest = this.manifestsById.get(agentId);
    if (!manifest || manifest.defaultAutoTitle === undefined) return undefined;
    const config = this.stateDb.getAgentConfig(agentId);
    if (typeof config?.settings?.auto_title === "boolean") return config.settings.auto_title;
    return config?.autoTitle ?? manifest.defaultAutoTitle;
  }

  effectiveAgentEnv(agentId: string): NodeJS.ProcessEnv {
    const custom = this.customAgent(agentId);
    const cfg = this.stateDb.getAgentConfig(agentId);
    return {
      ...(this.env ?? process.env),
      ...(custom ? custom.env : (cfg?.env ?? {})),
    };
  }

  effectivePluginSettings(agentId: string): Record<string, unknown> {
    if (this.customAgent(agentId)) return {};
    const manifest = this.manifestsById.get(agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    return buildEffectivePluginSettings(agentId, manifest, config);
  }

  effectiveProxy(agentId: string): ProxyConfig {
    const custom = this.customAgent(agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    if (custom) {
      return config?.proxy ?? custom.proxy ?? { ...DEFAULT_PROXY_CONFIG };
    }
    return config?.proxy ?? { ...DEFAULT_PROXY_CONFIG };
  }

  lastScanEntries(): AgentScanEntry[] {
    return this.lastScan ?? [];
  }

  invalidateScanCache(): void {
    this.cacheDb.invalidateAgentsScan();
    this.lastScan = null;
  }

  private buildScanFingerprint(customAgents: readonly CustomAgentRecord[]): string {
    const baseEnv = this.env ?? process.env;
    const overrides: Record<string, unknown> = {};
    for (const m of this.listManifests()) {
      const cfg = this.stateDb.getAgentConfig(m.id);
      if (!cfg) continue;
      const deps = new Set(m.lifecycleHints?.probeDependsOn ?? ["command", "env"]);
      const sig: Record<string, unknown> = {};
      if (deps.has("command") && cfg.command) sig.command = cfg.command;
      if (deps.has("args") && cfg.args?.length) sig.args = cfg.args;
      if (deps.has("env") && cfg.env && Object.keys(cfg.env).length > 0) {
        sig.env = Object.entries(cfg.env).sort(([a], [b]) => a.localeCompare(b));
      }
      if (deps.has("settings") && cfg.settings && Object.keys(cfg.settings).length > 0) {
        sig.settings = cfg.settings;
      }
      if (Object.keys(sig).length > 0) overrides[m.id] = sig;
    }
    return hashLaunchFingerprint({
      platform: this.platform,
      path: baseEnv.PATH ?? "",
      manifests: this.manifestOrder,
      overrides,
      custom: customAgents.map((c) => [c.agentId, c.name, c.protocol, c.command]),
    });
  }

  async scan(
    forceRefresh = false,
    runningAgents?: ReadonlyMap<string, { program?: string | null; version?: string | null }>,
  ): Promise<AgentScanEntry[]> {
    if (!forceRefresh && this.scanInFlight) {
      return this.scanInFlight;
    }

    const run = (async (): Promise<AgentScanEntry[]> => {
      const customs = this.customAgents();

      // Synthetic catalog or test-injected probeBinary/probeTool uses `scanAgents` directly.
      if (this.explicitCatalog || this.probeBinary || this.probeTool) {
        const catalogForScan: readonly CatalogAgent[] = this.explicitCatalog ?? this.manifestsAsCatalogAgents();
        const commandOverrides = new Map<string, string>();
        const agentConfigs = new Map<string, Pick<AgentConfigRecord, "command" | "args" | "env">>();
        for (const agent of catalogForScan) {
          const cfg = this.stateDb.getAgentConfig(agent.id);
          if (cfg) {
            agentConfigs.set(agent.id, { command: cfg.command, args: cfg.args, env: cfg.env });
            const cmd = cfg.command?.trim();
            if (cmd) commandOverrides.set(agent.id, cmd);
          }
        }
        const entries = await scanAgents({
          catalog: catalogForScan,
          customAgents: customs,
          cacheDb: this.cacheDb,
          forceRefresh,
          platform: this.platform,
          ...(commandOverrides.size > 0 ? { commandOverrides } : {}),
          ...(agentConfigs.size > 0 ? { agentConfigs } : {}),
          ...(runningAgents && runningAgents.size > 0 ? { runningAgents } : {}),
          ...(this.env ? { env: this.env } : {}),
          ...(this.probeBinary ? { probeBinary: this.probeBinary } : {}),
          ...(this.probeTool ? { probeTool: this.probeTool } : {}),
          now: this.now,
        });
        this.lastScan = entries;
        this.telemetry?.recordInstalledAgents(
          entries.filter((entry) => entry.installed).map((entry) => entry.agent_id),
        );
        return entries;
      }

      // Production path: probe all plugin agents through `PluginRuntimeBridge` with 30s SWR cache.
      if (this.hasLiveBridge) {
        await this.refreshCatalog();
      }
      const fingerprint = this.buildScanFingerprint(customs);
      if (!forceRefresh) {
        const cached = this.cacheDb.getAgentsScan<AgentScanEntry>();
        const knownIds = this.knownAgentIds();
        if (cached.size === knownIds.length && knownIds.every((id) => cached.has(id))) {
          const first = cached.values().next().value;
          const age = first ? this.now() - Date.parse(first.updatedAt) : Number.POSITIVE_INFINITY;
          if (first && first.sourceFingerprint === fingerprint && age < SCAN_CACHE_TTL_MS) {
            const entries = knownIds.map((id) => cached.get(id)!.data);
            this.lastScan = entries;
            return entries;
          }
        }
      }

      const baseEnv = inheritedEnv(this.env ?? process.env);
      const nodePlat = nodePlatformOf(this.platform);
      const toolCache = new Map<string, boolean>();
      const hasTool = (name: string): boolean => {
        const cachedTool = toolCache.get(name);
        if (cachedTool !== undefined) return cachedTool;
        const ok = findExecutable([name], { env: baseEnv, platform: nodePlat }) !== undefined;
        toolCache.set(name, ok);
        return ok;
      };
      const externalNpmAvailable = hasTool("npm");
      const bridge = this.getBridge();
      await bridge.ready;

      const manifests = this.listManifests();
      const builtinEntries = await Promise.all(
        manifests.map(async (manifest): Promise<AgentScanEntry> => {
          const cfg = this.stateDb.getAgentConfig(manifest.id);
          const mergedEnv = { ...baseEnv, ...(cfg?.env ?? {}) };
          const settings = this.effectivePluginSettings(manifest.id);
          const probed = await bridge
            .probeAgent(manifest.id, {
              platform: this.platform,
              env: mergedEnv,
              ...(cfg?.command?.trim() ? { customCommand: cfg.command.trim() } : {}),
              ...(cfg?.args ? { args: cfg.args } : {}),
              settings,
            })
            .catch(() => ({ installed: false, program: null, version: null }));

          const runningFallback = runningAgents?.get(manifest.id);
          const installed = probed.installed || Boolean(runningFallback);
          const program = probed.program ?? runningFallback?.program ?? null;
          const version = probed.version ?? runningFallback?.version ?? null;
          const missing =
            installed && manifest.adapter && !cfg?.command?.trim() && !hasTool("npx")
              ? "npx"
              : null;
          const methods: AgentScanEntry["install_methods"] = (manifest.installMethods ?? [])
            .filter((m) => m.platforms.includes(this.platform))
            .map((m: AgentInstallMethod) => ({
              id: m.id,
              command: m.command,
              needs: m.needs ?? null,
              available: m.id === "npm" ? true : m.needs ? hasTool(m.needs) : true,
            }));

          return {
            agent_id: manifest.id,
            name: manifest.name,
            kind: "builtin",
            protocol: manifest.protocol,
            installed,
            program,
            missing,
            version,
            website: manifest.website ?? null,
            login: manifest.loginArgs ? [...manifest.loginArgs] : null,
            install_methods: methods,
            external_npm_available: externalNpmAvailable,
          };
        }),
      );

      const customEntries = await Promise.all(
        customs.map(async (custom): Promise<AgentScanEntry> => {
          const found = await defaultProbeBinary([custom.command], {
            folders: [],
            env: { ...baseEnv, ...custom.env },
          }).catch(() => ({ path: undefined, version: null }));
          const runningFallback = runningAgents?.get(custom.agentId);
          return {
            agent_id: custom.agentId,
            name: custom.name,
            kind: "custom",
            protocol: custom.protocol,
            installed: Boolean(found.path || runningFallback),
            program: found.path ?? runningFallback?.program ?? null,
            missing: null,
            version: found.version ?? runningFallback?.version ?? null,
            website: null,
            login: null,
            install_methods: [],
            external_npm_available: externalNpmAvailable,
          };
        }),
      );

      const entries = [...builtinEntries, ...customEntries];
      try {
        this.cacheDb.setAgentsScan(
          entries.map((data) => ({ agentId: data.agent_id, data })),
          fingerprint,
        );
      } catch {
        // Best-effort cache write.
      }
      this.lastScan = entries;
      this.telemetry?.recordInstalledAgents(
        entries.filter((entry) => entry.installed).map((entry) => entry.agent_id),
      );
      return entries;
    })();

    if (!forceRefresh) {
      const tracked = run.finally(() => {
        if (this.scanInFlight === tracked) this.scanInFlight = null;
      });
      this.scanInFlight = tracked;
      return tracked;
    }
    return run;
  }

  /** Re-probe a single manifest agent on launch miss when `manifest.lifecycleHints.reprobeOnLaunchMiss` is set. */
  async reprobeSingleAgent(agentId: string): Promise<AgentScanEntry | undefined> {
    const manifest = this.manifestsById.get(agentId);
    if (!manifest) return undefined;
    if (this.probeBinary || this.explicitCatalog) {
      const refreshed = await this.scan(true).catch(() => this.lastScan ?? []);
      return refreshed.find((e) => e.agent_id === agentId);
    }
    const cfg = this.stateDb.getAgentConfig(agentId);
    const mergedEnv = envToRecord(this.effectiveAgentEnv(agentId));
    const settings = this.effectivePluginSettings(agentId);
    const bridge = this.getBridge();
    await bridge.ready;
    const fresh = await bridge
      .probeAgent(agentId, {
        platform: this.platform,
        env: mergedEnv,
        ...(cfg?.command?.trim() ? { customCommand: cfg.command.trim() } : {}),
        ...(cfg?.args ? { args: cfg.args } : {}),
        settings,
      })
      .catch(() => ({ installed: false, program: null, version: null }));
    if (!fresh.installed) return this.lastScan?.find((e) => e.agent_id === agentId);

    const prev = this.lastScan?.find((e) => e.agent_id === agentId);
    const updated: AgentScanEntry = prev
      ? {
          ...prev,
          installed: true,
          program: fresh.program ?? prev.program,
          version: fresh.version ?? prev.version,
        }
      : {
          agent_id: manifest.id,
          name: manifest.name,
          kind: "builtin",
          protocol: manifest.protocol,
          installed: true,
          program: fresh.program ?? null,
          missing: null,
          version: fresh.version ?? null,
          website: manifest.website ?? null,
          login: manifest.loginArgs ? [...manifest.loginArgs] : null,
          install_methods: [],
        };
    if (this.lastScan) {
      this.lastScan = this.lastScan.map((e) => (e.agent_id === agentId ? updated : e));
    }
    return updated;
  }

  async resolveLaunchPlan(agentId: string): Promise<HubLaunchPlanResult> {
    let scan = await this.scan(false).catch(() => this.lastScan ?? []);
    const config = this.stateDb.getAgentConfig(agentId);
    const custom = this.customAgent(agentId);
    const manifest = this.manifestsById.get(agentId);
    let scanEntry = scan.find((e) => e.agent_id === agentId);

    if (
      !custom &&
      manifest?.lifecycleHints?.reprobeOnLaunchMiss === true &&
      scanEntry?.installed === false &&
      !config?.command
    ) {
      const reprobed = await this.reprobeSingleAgent(agentId);
      if (reprobed) scanEntry = reprobed;
    }

    const providerEnv =
      this.agentConfig?.activeLaunchEnv(agentId) ?? this.ccSwitch?.activeLaunchEnv(agentId);

    if (this.explicitCatalog) {
      const legacy = resolveAgentLaunchSpec({
        agentId,
        catalog: this.explicitCatalog,
        config,
        custom,
        program: scanEntry?.program ?? null,
        ...(scanEntry ? { installed: scanEntry.installed } : {}),
        ...(providerEnv ? { providerEnv } : {}),
      });
      if (!legacy.ok) return legacy;
      return {
        ok: true,
        agentId,
        name: legacy.spec.name,
        protocol: legacy.spec.protocol,
        isCustom: custom !== null,
        command: legacy.spec.command,
        args: legacy.spec.args,
        env: legacy.spec.env,
        settings: this.effectivePluginSettings(agentId),
        fingerprint: legacy.spec.fingerprint,
        ...(custom
          ? {
              customLaunch: {
                protocol: custom.protocol,
                command: custom.command,
                args: custom.args,
              },
            }
          : {}),
        legacySpec: legacy.spec,
      };
    }

    if (custom) {
      const cmd = custom.command.trim();
      if (!cmd) return { ok: false, error: `Agent ${agentId} has no command to start` };
      const env: Record<string, string> = { ...(providerEnv ?? {}), ...custom.env };
      const proxy = this.effectiveProxy(agentId);
      const fingerprint = hashLaunchFingerprint({
        kind: "custom",
        agentId,
        protocol: custom.protocol,
        cmd,
        args: custom.args,
        env,
        proxy,
      });
      const legacySpec: AgentLaunchSpec = {
        agentId,
        name: custom.name,
        protocol: custom.protocol,
        native: null,
        command: cmd,
        args: [...custom.args],
        env,
        proxy,
        fingerprint,
      };
      return {
        ok: true,
        agentId,
        name: custom.name,
        protocol: custom.protocol,
        isCustom: true,
        command: cmd,
        args: [...custom.args],
        env,
        settings: {},
        fingerprint,
        customLaunch: {
          protocol: custom.protocol,
          command: cmd,
          args: [...custom.args],
        },
        legacySpec,
      };
    }

    if (!manifest) {
      return { ok: false, error: `Unknown agent: ${agentId}` };
    }

    const installed = scanEntry?.installed;
    const explicitCmd = config?.command?.trim() || null;
    if (installed === false && !explicitCmd) {
      return {
        ok: false,
        error: `${manifest.name} is not installed on this device`,
      };
    }

    const baseEnv = inheritedEnv(this.env ?? process.env);
    const probeEnv: Record<string, string> = {
      ...(providerEnv ?? {}),
      ...(config?.env ?? {}),
    };
    const folders = [...(manifest.folders ?? []), ...managedToolsCatalogFolders(baseEnv)];
    const resolvedProgram =
      explicitCmd ??
      scanEntry?.program ??
      (manifest.programs?.length
        ? findProgram(manifest.programs, {
            folders,
            env: { ...baseEnv, ...probeEnv },
            platform: nodePlatformOf(this.platform),
          }) ?? manifest.programs[0]
        : null) ??
      null;
    const mergedUserEnv: Record<string, string> = {
      ...(providerEnv ?? {}),
      ...(manifest.programEnv && resolvedProgram ? { [manifest.programEnv]: resolvedProgram } : {}),
      ...(config?.env ?? {}),
    };

    const supportsArgs = manifest.capabilities?.supportsArgs !== false;
    const extraArgs = supportsArgs ? (config?.args ?? []) : [];
    const settings = this.effectivePluginSettings(agentId);
    const proxy = this.effectiveProxy(agentId);

    // Settings keys with `restartRequired === false` (e.g. hot-updated storage dir) and `auto_title`
    // (synced live via `RuntimeSessionHints`) must not alter the launch fingerprint.
    const restartSettings: Record<string, unknown> = {};
    const schemaByKey = new Map((manifest.settingsSchema ?? []).map((f) => [f.key, f]));
    for (const [k, v] of Object.entries(settings)) {
      if (k === "auto_title") continue;
      const field = schemaByKey.get(k);
      if (field?.restartRequired === false) continue;
      restartSettings[k] = v;
    }

    const fingerprint = hashLaunchFingerprint({
      kind: "plugin",
      agentId,
      protocol: manifest.protocol,
      command: resolvedProgram,
      args: extraArgs,
      env: mergedUserEnv,
      settings: restartSettings,
      proxy,
    });

    const fullArgs = mergeBuiltInArgs(manifest.baseArgs ?? [], extraArgs);
    const legacySpec: AgentLaunchSpec = {
      agentId,
      name: manifest.name,
      protocol: manifest.protocol,
      native: null,
      command: resolvedProgram ?? agentId,
      args: fullArgs,
      env: mergedUserEnv,
      proxy,
      ...(manifest.acpPreferredVersion !== undefined
        ? { acpPreferredVersion: manifest.acpPreferredVersion }
        : {}),
      ...(manifest.acpAllowNoSessionList ? { acpAllowNoSessionList: true } : {}),
      ...(manifest.sessionTranscriptDirs?.length
        ? { sessionTranscriptDirs: manifest.sessionTranscriptDirs }
        : {}),
      ...projectLegacyLaunchSpecFields(agentId, settings),
      fingerprint,
    };

    return {
      ok: true,
      agentId,
      name: manifest.name,
      protocol: manifest.protocol,
      isCustom: false,
      command: resolvedProgram,
      args: extraArgs,
      env: mergedUserEnv,
      settings,
      fingerprint,
      legacySpec,
    };
  }

  /** Build a `CatalogAgent`-shaped fallback view solely when a unit test injects `probeBinary`/`probeTool`. */
  private manifestsAsCatalogAgents(): CatalogAgent[] {
    return this.listManifests().map((m) => ({
      id: m.id,
      name: m.name,
      website: m.website ?? "",
      protocol: m.protocol,
      programs: m.programs ?? [m.id],
      ...(m.serverPrograms ? { serverPrograms: m.serverPrograms } : {}),
      ...(m.folders ? { folders: m.folders } : {}),
      ...(m.baseArgs ? { args: m.baseArgs } : {}),
      ...(m.adapter !== undefined ? { adapter: m.adapter } : {}),
      ...(m.programEnv !== undefined ? { programEnv: m.programEnv } : {}),
      ...(m.acpPreferredVersion !== undefined ? { acpPreferredVersion: m.acpPreferredVersion } : {}),
      ...(m.acpAllowNoSessionList ? { acpAllowNoSessionList: true } : {}),
      ...(m.sessionTranscriptDirs?.length ? { sessionTranscriptDirs: m.sessionTranscriptDirs } : {}),
      ...(m.capabilities?.supportsArgs !== undefined ? { supportsArgs: m.capabilities.supportsArgs } : {}),
      ...(m.loginArgs ? { login: m.loginArgs } : {}),
      ...(m.logoutArgs ? { logout: m.logoutArgs } : {}),
      ...(m.scratchDirs ? { scratchDirs: m.scratchDirs } : {}),
      install: m.installMethods ?? [],
    }));
  }

  resolveProgramForLogin(agentId: string, env: NodeJS.ProcessEnv = process.env): string {
    const cfg = this.stateDb.getAgentConfig(agentId);
    if (cfg?.command?.trim()) return cfg.command.trim();
    const scanEntry = this.lastScan?.find((e) => e.agent_id === agentId);
    if (scanEntry?.program?.trim()) return scanEntry.program.trim();
    const manifest = this.manifestsById.get(agentId);
    if (manifest?.programs?.length) {
      const folders = [...(manifest.folders ?? []), ...managedToolsCatalogFolders(env)];
      const found = findExecutable(manifest.programs, {
        folders,
        env,
        platform: nodePlatformOf(this.platform),
      });
      if (found) return found;
      return manifest.programs[0]!;
    }
    return agentId;
  }
}

export type { AgentLaunchResolution };
