/**
 * `AgentServiceHubAccessor`: thin manifest/runtime accessor over `MultiAgentAapHub` that
 * routes 100% through `hub` in production while gracefully supporting isolated unit tests
 * that construct `AgentsService` with a minimal stub `hub` + `catalog`.
 *
 * ZERO hardcoded Agent IDs.
 */

import path from "node:path";

import { inheritedEnv } from "../../common/child-env.js";
import { findExecutable } from "../../common/executable.js";
import {
  DEFAULT_PROXY_CONFIG,
  applyAgentProxyEnv,
  detectSystemProxy,
  type DetectedSystemProxy,
  type ProxyConfig,
} from "../../common/network-proxy.js";
import { resolveScratchDir } from "../../common/paths.js";
import {
  createInProcessPluginBridge,
  type PluginRuntimeBridge,
} from "../../plugin-host/bridge.js";
import type { AgentPluginManifest } from "../../plugin-sdk/index.js";
import {
  getStaticBuiltinManifests,
  manifestFromCatalogAgent,
} from "../../plugins/builtin/static-manifests.js";
import type { AgentPlatform, CatalogAgent } from "../../runtime/agents/agent-catalog.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { StateDb } from "../../storage/state-db.js";
import { buildEffectivePluginSettings } from "../legacy-agent-settings-compat.js";

function nodePlatformOf(platform: AgentPlatform): NodeJS.Platform {
  if (platform === "windows") return "win32";
  if (platform === "macos") return "darwin";
  return "linux";
}

const NO_SYSTEM_PROXY: DetectedSystemProxy = {
  httpUrl: null,
  httpsUrl: null,
  socksUrl: null,
  noProxy: null,
  source: "none",
};

function envToStringRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface AgentServiceHubAccessorOptions {
  readonly hub: MultiAgentAapHub;
  readonly stateDb: StateDb;
  readonly externalBridge?: PluginRuntimeBridge;
  readonly explicitCatalog?: readonly CatalogAgent[];
  readonly detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  readonly platform: AgentPlatform;
  readonly env?: NodeJS.ProcessEnv;
}

export class AgentServiceHubAccessor {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly externalBridge: PluginRuntimeBridge | undefined;
  private readonly detectSystemProxyFn: (() => Promise<DetectedSystemProxy>) | undefined;
  private readonly platform: AgentPlatform;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly fallbackManifests: ReadonlyMap<string, AgentPluginManifest>;
  private ownFallbackBridge: PluginRuntimeBridge | null = null;

  constructor(options: AgentServiceHubAccessorOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.externalBridge = options.externalBridge;
    this.detectSystemProxyFn = options.detectSystemProxy;
    this.platform = options.platform;
    this.env = options.env;
    const manifests = options.explicitCatalog
      ? options.explicitCatalog.map(manifestFromCatalogAgent)
      : getStaticBuiltinManifests();
    this.fallbackManifests = new Map(manifests.map((m) => [m.id, m]));
  }

  getBridge(): PluginRuntimeBridge {
    if (this.externalBridge) return this.externalBridge;
    const hubBridge = (this.hub as { pluginBridge?: PluginRuntimeBridge }).pluginBridge;
    if (hubBridge) return hubBridge;
    if (!this.ownFallbackBridge) {
      this.ownFallbackBridge = createInProcessPluginBridge({
        dataDir: path.dirname(this.stateDb.dbPath),
        stateDb: this.stateDb,
        ...(this.env ? { env: this.env } : {}),
      });
    }
    return this.ownFallbackBridge;
  }

  /** Read Plugin Host snapshot without lazily booting an in-process Cordis bridge in stub-hub unit tests. */
  peekHostSnapshot() {
    if (this.externalBridge) return this.externalBridge.getHostSnapshot();
    const peekFn = (this.hub as { peekPluginHostSnapshot?: () => ReturnType<PluginRuntimeBridge["getHostSnapshot"]> | null })
      .peekPluginHostSnapshot;
    if (typeof peekFn === "function") return peekFn.call(this.hub);
    return this.ownFallbackBridge?.getHostSnapshot() ?? null;
  }

  manifestOf(agentId: string): AgentPluginManifest | undefined {
    const fn = (this.hub as { manifestOf?: (id: string) => AgentPluginManifest | undefined }).manifestOf;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    return this.fallbackManifests.get(agentId);
  }

  knownAgentIds(): string[] {
    const fn = (this.hub as { knownAgentIds?: () => string[] }).knownAgentIds;
    if (typeof fn === "function") return fn.call(this.hub);
    const ids = new Set<string>(this.fallbackManifests.keys());
    for (const c of this.stateDb.listCustomAgents()) ids.add(c.agentId);
    return [...ids];
  }

  effectivePluginSettings(agentId: string): Record<string, unknown> {
    const fn = (this.hub as { effectivePluginSettings?: (id: string) => Record<string, unknown> })
      .effectivePluginSettings;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    return buildEffectivePluginSettings(
      agentId,
      this.manifestOf(agentId),
      this.stateDb.getAgentConfig(agentId),
    );
  }

  effectiveAgentEnv(agentId: string): NodeJS.ProcessEnv {
    const fn = (this.hub as { effectiveAgentEnv?: (id: string) => NodeJS.ProcessEnv }).effectiveAgentEnv;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    const custom = this.manifestOf(agentId) === undefined ? this.stateDb.getCustomAgent(agentId) : null;
    const cfg = this.stateDb.getAgentConfig(agentId);
    return { ...inheritedEnv(this.env ?? process.env), ...(custom?.env ?? cfg?.env ?? {}) };
  }

  /**
   * Resolves the full runtime environment for an agent (`auth_status`, `sign_out`, `subscription_usage`),
   * combining user login shell environment, configured per-agent proxy (system / custom / direct),
   * and per-agent explicit env overrides.
   */
  async resolveAgentRuntimeEnv(agentId: string): Promise<Record<string, string>> {
    const agentProxy = this.effectiveProxy(agentId);
    const resolveSysProxy =
      this.detectSystemProxyFn ?? (() => detectSystemProxy({ forceRefresh: true }));
    const systemProxy =
      agentProxy.mode === "system"
        ? await resolveSysProxy().catch(() => NO_SYSTEM_PROXY)
        : NO_SYSTEM_PROXY;
    const custom = this.manifestOf(agentId) === undefined ? this.stateDb.getCustomAgent(agentId) : null;
    const cfg = this.stateDb.getAgentConfig(agentId);
    const explicitOverlay = custom?.env ?? cfg?.env ?? undefined;
    const base = inheritedEnv(this.env ?? process.env);
    const resolved = applyAgentProxyEnv(base, agentProxy, systemProxy, explicitOverlay);
    return envToStringRecord(resolved);
  }

  effectiveProxy(agentId: string): ProxyConfig {
    const fn = (this.hub as { effectiveProxy?: (id: string) => ProxyConfig }).effectiveProxy;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    const custom = this.manifestOf(agentId) === undefined ? this.stateDb.getCustomAgent(agentId) : null;
    const cfg = this.stateDb.getAgentConfig(agentId);
    return cfg?.proxy ?? custom?.proxy ?? { ...DEFAULT_PROXY_CONFIG };
  }

  supportsArgs(agentId: string): boolean {
    const fn = (this.hub as { supportsArgs?: (id: string) => boolean }).supportsArgs;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    return this.manifestOf(agentId)?.capabilities?.supportsArgs !== false;
  }

  baseArgs(agentId: string): string[] {
    const fn = (this.hub as { baseArgs?: (id: string) => string[] }).baseArgs;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    return [...(this.manifestOf(agentId)?.baseArgs ?? [])];
  }

  canSignOut(agentId: string): boolean {
    const fn = (this.hub as { canSignOut?: (id: string) => boolean }).canSignOut;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    return Boolean(this.manifestOf(agentId)?.capabilities?.supportsLogout);
  }

  supportsUsage(agentId: string): boolean {
    const fn = (this.hub as { supportsUsage?: (id: string) => boolean }).supportsUsage;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    return Boolean(this.manifestOf(agentId)?.capabilities?.supportsUsage);
  }

  defaultScratchDirs(agentId: string): string[] {
    const fn = (this.hub as { defaultScratchDirs?: (id: string) => string[] }).defaultScratchDirs;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    const dirs = this.manifestOf(agentId)?.scratchDirs ?? [];
    const out: string[] = [];
    for (const raw of dirs) {
      try {
        const resolved = resolveScratchDir(raw);
        if (!out.includes(resolved)) out.push(resolved);
      } catch {
        // ignore invalid default scratch dir
      }
    }
    return out;
  }

  effectiveScratchDirs(agentId: string): string[] {
    const fn = (this.hub as { effectiveScratchDirs?: (id: string) => string[] }).effectiveScratchDirs;
    if (typeof fn === "function") return fn.call(this.hub, agentId);
    const custom = this.manifestOf(agentId) === undefined ? this.stateDb.getCustomAgent(agentId) : null;
    if (custom) return [...custom.scratchDirs];
    const configured = this.stateDb.getAgentConfig(agentId)?.scratchDirs;
    if (configured !== null && configured !== undefined) return [...configured];
    return this.defaultScratchDirs(agentId);
  }

  resolveProgramForLogin(agentId: string, env: NodeJS.ProcessEnv = process.env): string {
    const fn = (this.hub as { resolveProgramForLogin?: (id: string, e?: NodeJS.ProcessEnv) => string })
      .resolveProgramForLogin;
    if (typeof fn === "function") return fn.call(this.hub, agentId, env);
    const cfg = this.stateDb.getAgentConfig(agentId);
    if (cfg?.command?.trim()) return cfg.command.trim();
    const scanEntry = this.hub.lastScanEntries().find((e) => e.agent_id === agentId);
    if (scanEntry?.program?.trim()) return scanEntry.program.trim();
    const manifest = this.manifestOf(agentId);
    if (manifest?.programs?.length) {
      const folders = [...(manifest.folders ?? []), ...managedToolsCatalogFolders(env)];
      return (
        findExecutable(manifest.programs, {
          folders,
          env,
          platform: nodePlatformOf(this.platform),
        }) ?? manifest.programs[0]!
      );
    }
    return agentId;
  }
}
