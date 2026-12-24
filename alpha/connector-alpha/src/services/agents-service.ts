/**
 * `aa.v3.Agents` MeshCall service: thin RPC surface & agent inventory/settings coordinator.
 *
 * Domain implementations live in focused sibling controllers under `src/services/agents/`:
 * - `schemas.ts`: wire Zod schemas and error/signal helpers
 * - `install-runner.ts` + `install-update-controller.ts`: detached installs, 6h update cache, updates
 * - `auth-controller.ts`: sign-in, cancel, read-only auth status, sign-out
 * - `providers-controller.ts`: legacy CC-Switch-compatible provider CRUD & bindings
 * - `config-and-integrations.ts`: first-party native `AgentConfigEngine` RPCs & desktop integrations
 * - `usage-controller.ts`: SWR subscription usage cache & detached deduplicated fetching
 *
 * Invariants:
 * - Client-only surface: `mcp` and `control_plane` callers are always rejected via `assertAllowed`.
 * - Secret boundary: `env` values never leave the device (`env_keys` names only on the wire).
 */
import { MeshCallError, mutates, query, service, stream, z, type RpcContext } from "meshcall";

import { defaultResolveCaller, mcpForbiddenError, type CallerIdentity } from "../common/caller.js";
import { inheritedEnv } from "../common/child-env.js";
import {
  DEFAULT_PROXY_CONFIG,
  proxyConfigToWire,
  validateProxyConfigInput,
  type DetectedSystemProxy,
  type ProxyConfig,
} from "../common/network-proxy.js";
import { resolveScratchDir } from "../common/paths.js";
import { ProxySettingsInputSchema } from "../common/proxy-schemas.js";
import type {
  AgentConfigApplyInput,
  AgentConfigEngine,
  AgentModelSpec,
  ModelVendorId,
  ProfileEndpointInput,
} from "../runtime/agent-config/index.js";
import type {
  AgentAuthStatus,
  ReadAgentAuthStatusOptions,
  RunAgentSignOutOptions,
} from "../runtime/agents/agent-auth.js";
import {
  AGENT_ID_PATTERN,
  agentCanSignOut,
  agentSupportsArgs,
  baseArgsForAgent,
  clearBadExecutableCache,
  findCatalogAgent,
  findProgram,
  type AgentInstallMethod,
  type AgentPlatform,
  type AgentScanEntry,
  type CatalogAgent,
} from "../runtime/agents/agent-catalog.js";
import type { AgentUpdateInfo, CheckAgentUpdateOptions } from "../runtime/agents/agent-updater.js";
import {
  ccSwitchAppOf,
  type CcSwitchApp,
  type CcSwitchStore,
  type ProviderApiFormat,
  type ProviderModelSpec,
} from "../runtime/agents/cc-switch.js";
import type { ManagedNpmInstallResult, RunManagedNpmInstallOptions } from "../runtime/agents/managed-npm.js";
import type { MultiAgentAapHub } from "../runtime/agents/multi-agent-aap-hub.js";
import { usageAgentOf, type SubscriptionUsage, type UsageAgent } from "../runtime/agents/subscription-usage.js";
import type { TelemetrySink } from "../runtime/telemetry/telemetry-reporter.js";
import type { CacheDb } from "../storage/cache-db.js";
import type { AgyAppDataDir, AgyTransport, StateDb } from "../storage/state-db.js";
import { AgentAuthController } from "./agents/auth-controller.js";
import {
  AgentConfigController,
  AgentDesktopIntegrationsController,
} from "./agents/config-and-integrations.js";
import { defaultInstallRunner, type InstallRunner, type InstallRunResult } from "./agents/install-runner.js";
import { AgentInstallUpdateController } from "./agents/install-update-controller.js";
import { AgentProvidersController } from "./agents/providers-controller.js";
import {
  AgentAuthStatusSchema,
  AgentConfigInspectionSchema,
  AgentConfigModelSpecSchema,
  AgentDesktopIntegrationStatusSchema,
  AgentInfoSchema,
  AgentProtocolSchema,
  AgentSettingsResultSchema,
  AgentSettingsSchema,
  AgentsEventSchema,
  AgentsListResponseSchema,
  AgyAppDataDirSchema,
  AgyTransportSchema,
  AppliedBindingSummarySchema,
  ApplyAgentConfigResponseSchema,
  CancelSignInResponseSchema,
  CcSwitchProviderInfoSchema,
  CheckAgentUpdatesResponseSchema,
  DeleteLocalProfileResponseSchema,
  DiffAgentConfigResponseSchema,
  InstallAgentResponseSchema,
  InstallAgySidecarResultSchema,
  InstallCodexBridgeResultSchema,
  ListAgentConfigsResponseSchema,
  ListLocalProfilesResponseSchema,
  ListProviderBindingsResponseSchema,
  ListProvidersResponseSchema,
  LocalProfileSummarySchema,
  ModelVendorIdSchema,
  ProfileEndpointInputSchema,
  ProviderApiFormatSchema,
  ProviderModelSpecSchema,
  RefreshSessionsResponseSchema,
  RemoveCustomAgentResponseSchema,
  RemoveProviderResponseSchema,
  RestoreAgentConfigResponseSchema,
  RestoreCodexDesktopConfigResultSchema,
  SignInResultSchema,
  SignOutResultSchema,
  SubscriptionUsageResponseSchema,
  SwitchProviderResponseSchema,
  UninstallCodexBridgeResultSchema,
  UpdateAgentResponseSchema,
  invalid,
  isAbsoluteOrHomeProgramPath,
  platformOf,
  toMeshError,
  type AgentInstallJobInfo,
} from "./agents/schemas.js";
import { AgentUsageController } from "./agents/usage-controller.js";

// Re-export all wire schemas, types, and runner helpers for backward compatibility.
export {
  AgentAuthStatusSchema,
  AgentConfigFileChangeSchema,
  AgentConfigInspectionSchema,
  AgentConfigModeSchema,
  AgentConfigModelSpecSchema,
  AgentDesktopIntegrationStatusSchema,
  AgentInfoSchema,
  AgentInstallJobSchema,
  AgentInstallJobStageSchema,
  AgentInstallMethodSchema,
  AgentSettingsResultSchema,
  AgentSettingsSchema,
  AgentUpdateInfoSchema,
  AgentUpdateStatusSchema,
  AgentsEventSchema,
  AgentsListResponseSchema,
  AgyNativeStatusSchema,
  AppliedBindingSummarySchema,
  ApplyAgentConfigResponseSchema,
  CancelSignInResponseSchema,
  CcSwitchProviderInfoSchema,
  CheckAgentUpdatesResponseSchema,
  CodexBridgeServiceStateSchema,
  CodexDesktopBridgeStatusSchema,
  DeleteLocalProfileResponseSchema,
  DiffAgentConfigResponseSchema,
  InstallAgentResponseSchema,
  InstallAgySidecarResultSchema,
  InstallCodexBridgeResultSchema,
  ListAgentConfigsResponseSchema,
  ListLocalProfilesResponseSchema,
  ListProviderBindingsResponseSchema,
  ListProvidersResponseSchema,
  LocalProfileEndpointSummarySchema,
  LocalProfileSummarySchema,
  ModelVendorIdSchema,
  ProfileEndpointInputSchema,
  ProviderApiFormatSchema,
  ProviderAppCapabilitiesSchema,
  ProviderBindingAgentStateSchema,
  ProviderBindingInfoSchema,
  ProviderModelSpecSchema,
  ReasoningEffortSchema,
  RefreshSessionsResponseSchema,
  RemoveCustomAgentResponseSchema,
  RemoveProviderResponseSchema,
  RestoreAgentConfigItemSchema,
  RestoreAgentConfigResponseSchema,
  RestoreCodexDesktopConfigResultSchema,
  SignInResultSchema,
  SignOutResultSchema,
  SubscriptionUsageResponseSchema,
  SwitchProviderResponseSchema,
  UninstallCodexBridgeResultSchema,
  UpdateAgentOutcomeSchema,
  UpdateAgentResponseSchema,
  type AgentInstallJobInfo,
  type AgentInstallJobStage,
} from "./agents/schemas.js";
export { defaultInstallRunner, type InstallRunner, type InstallRunResult } from "./agents/install-runner.js";

const MAX_AGENTS_WATCH_QUEUE = 512;

export interface AgentsServiceOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  catalog: readonly CatalogAgent[];
  agentConfig?: AgentConfigEngine;
  ccSwitch?: CcSwitchStore;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
  installRunner?: InstallRunner;
  /** Managed npm installer/updater for `~/.agents-anywhere/tools/` (injectable for tests). */
  managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  /** On-demand built-in agent update checker (injectable for tests). */
  updateChecker?: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  /** Custom OS system proxy detector for service-proxy env injection (injectable for tests). */
  detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  /** Reads Claude / Codex / Antigravity subscription usage (default: the agent's own sign-in on this device). */
  usageReader?: (agent: UsageAgent) => Promise<SubscriptionUsage>;
  /** On-demand read-only auth status probe (injectable for tests). */
  authStatusReader?: (options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>;
  /** On-demand sign-out runner (injectable for tests). */
  signOutRunner?: (options: RunAgentSignOutOptions) => Promise<{ message: string | null }>;
  platform?: AgentPlatform;
  /** Optional base process environment override (injectable for tests). */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Windows handle-release delay after stopping an agent before updating (default 400ms; injectable for tests). */
  windowsUpdateSettleMs?: number;
  /** Windows retry delay when an update hits a transient file lock (default 1200ms; injectable for tests). */
  windowsUpdateRetryDelayMs?: number;
  /** Optional anonymized telemetry sink for install / update outcomes. */
  telemetry?: TelemetrySink;
}

@service("aa.v3.Agents", {
  targeted: true,
  description:
    "Device-level agent operations: installation scan, local agent settings (`state.db`), enable / disable / restart of agent processes, custom agents (ACP or native AAP), install and sign-in, CC Switch providers and subscription usage. Never exposes environment values or provider keys.",
})
export class AgentsService {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly catalog: readonly CatalogAgent[];
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;
  private readonly platform: AgentPlatform;

  private readonly installUpdates: AgentInstallUpdateController;
  private readonly auth: AgentAuthController;
  private readonly providers: AgentProvidersController;
  private readonly usage: AgentUsageController;
  private readonly nativeConfig: AgentConfigController;
  private readonly desktopIntegrations: AgentDesktopIntegrationsController;

  constructor(options: AgentsServiceOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.catalog = options.catalog;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
    this.platform = options.platform ?? platformOf();
    const now = options.now ?? Date.now;

    const requireKnown = (agentId: string) => this.requireKnown(agentId);
    const customAgent = (agentId: string) => this.customAgent(agentId);

    this.usage = new AgentUsageController({
      hub: this.hub,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      effectiveProxyOf: (agentId) => this.effectiveProxyOf(agentId),
      ...(options.usageReader ? { usageReader: options.usageReader } : {}),
      now,
    });

    this.installUpdates = new AgentInstallUpdateController({
      hub: this.hub,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      catalog: this.catalog,
      platform: this.platform,
      ...(options.env ? { env: options.env } : {}),
      now,
      ...(options.installRunner ? { installRunner: options.installRunner } : {}),
      ...(options.managedNpmRunner ? { managedNpmRunner: options.managedNpmRunner } : {}),
      ...(options.updateChecker ? { updateChecker: options.updateChecker } : {}),
      ...(options.detectSystemProxy ? { detectSystemProxy: options.detectSystemProxy } : {}),
      ...(options.windowsUpdateSettleMs !== undefined ? { windowsUpdateSettleMs: options.windowsUpdateSettleMs } : {}),
      ...(options.windowsUpdateRetryDelayMs !== undefined
        ? { windowsUpdateRetryDelayMs: options.windowsUpdateRetryDelayMs }
        : {}),
      ...(options.telemetry ? { telemetry: options.telemetry } : {}),
      requireKnown,
    });

    this.auth = new AgentAuthController({
      hub: this.hub,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      catalog: this.catalog,
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      ...(this.ccSwitch ? { ccSwitch: this.ccSwitch } : {}),
      ...(options.authStatusReader ? { authStatusReader: options.authStatusReader } : {}),
      ...(options.signOutRunner ? { signOutRunner: options.signOutRunner } : {}),
      requireKnown,
      customAgent,
      invalidateUsage: (id) => this.usage.invalidate(id),
      getFreshCachedUsage: (id) => this.usage.getFreshCachedUsage(id),
      fetchUsageDetached: (id, agent) => this.usage.fetchDetached(id, agent),
    });

    this.providers = new AgentProvidersController({
      hub: this.hub,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      ...(this.ccSwitch ? { ccSwitch: this.ccSwitch } : {}),
      requireKnown,
      customAgent,
      invalidateUsage: (id) => this.usage.invalidate(id),
    });

    this.nativeConfig = new AgentConfigController({
      hub: this.hub,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      invalidateUsage: (id) => this.usage.invalidate(id),
    });

    this.desktopIntegrations = new AgentDesktopIntegrationsController({
      hub: this.hub,
      stateDb: this.stateDb,
      requireKnown,
    });
  }

  /** Retained for unit test inspection of active install job state. */
  private get installJobs(): Map<string, AgentInstallJobInfo> {
    return this.installUpdates.installJobs;
  }

  /** Clients only: MCP and the control plane never reach agent operations. Client calls are device activity. */
  private assertAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") throw mcpForbiddenError("aa.v3.Agents");
    this.hub.noteActivity();
    return caller;
  }

  private requireKnown(agentId: string): void {
    if (!this.hub.isKnownAgent(agentId)) {
      throw new MeshCallError("not_found", `Unknown agent: ${agentId}`, {
        retryable: false,
        details: { reason: "agent_not_found", agent_id: agentId },
      });
    }
  }

  private customAgent(agentId: string) {
    if (findCatalogAgent(this.catalog, agentId) !== undefined) return null;
    return this.stateDb.getCustomAgent(agentId);
  }

  private effectiveProxyOf(agentId: string): ProxyConfig {
    const custom = this.customAgent(agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    if (custom) {
      return config?.proxy ?? custom.proxy ?? { ...DEFAULT_PROXY_CONFIG };
    }
    return config?.proxy ?? { ...DEFAULT_PROXY_CONFIG };
  }

  private isBuiltInCustomized(agentId: string): boolean {
    if (this.customAgent(agentId)) return false;
    const cfg = this.stateDb.getAgentConfig(agentId);
    if (!cfg) return false;
    const hasArgs =
      agentSupportsArgs(this.catalog, agentId, null) && cfg.args !== null && cfg.args.length > 0;
    const hasEnv = cfg.env !== null && Object.keys(cfg.env).length > 0;
    const hasProxy =
      cfg.proxy != null &&
      (cfg.proxy.mode !== DEFAULT_PROXY_CONFIG.mode || cfg.proxy.url !== null || cfg.proxy.noProxy !== null);
    return cfg.command !== null || hasArgs || hasEnv || hasProxy;
  }

  private infoOf(
    agentId: string,
    scan: readonly AgentScanEntry[],
    ccProviderIds?: Partial<Record<CcSwitchApp, string>>,
  ) {
    const runtime = this.hub.runtimeInfo(agentId);
    const entry = scan.find((e) => e.agent_id === agentId);
    const ccApp = ccSwitchAppOf(agentId);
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
    const installJob = this.installUpdates.getVisibleInstallJob(agentId, installed);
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
      can_sign_out: installed && agentCanSignOut(this.catalog, agentId),
      scratch_dirs: this.hub.effectiveScratchDirs(agentId),
      default_scratch_dirs: this.hub.defaultScratchDirs(agentId),
      agy_app_data_dir: this.hub.effectiveAgyAppDataDir(agentId),
      ...(this.hub.effectiveAgyTransport(agentId) !== undefined
        ? { agy_transport: this.hub.effectiveAgyTransport(agentId) }
        : {}),
      ...(this.hub.effectiveCodexDesktopBridge(agentId) !== undefined
        ? { codex_desktop_bridge: this.hub.effectiveCodexDesktopBridge(agentId) }
        : {}),
      auto_title: this.hub.effectiveAutoTitle(agentId),
      usage_supported: usageAgentOf(agentId) !== undefined,
      cc_switch_supported: this.providers.capabilitiesFor(agentId) !== null,
    };
  }

  private settingsOf(agentId: string) {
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
        scratch_dirs: this.hub.effectiveScratchDirs(agentId),
        default_scratch_dirs: [],
        agy_app_data_dir: null,
        proxy: proxyConfigToWire(this.effectiveProxyOf(agentId)),
        updated_at: custom.updatedAt,
      };
    }
    const catalogAgent = findCatalogAgent(this.catalog, agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    const supportsArgs = agentSupportsArgs(this.catalog, agentId, null);
    return {
      agent_id: agentId,
      kind: "builtin" as const,
      name: catalogAgent?.name ?? agentId,
      protocol: catalogAgent?.protocol ?? ("acp" as const),
      enabled: config?.enabled ?? false,
      command: config?.command ?? null,
      args: supportsArgs ? (config?.args ?? null) : null,
      supports_args: supportsArgs,
      base_args: baseArgsForAgent(this.catalog, agentId, null),
      env_keys: Object.keys(config?.env ?? {}).sort(),
      scratch_dirs: this.hub.effectiveScratchDirs(agentId),
      default_scratch_dirs: this.hub.defaultScratchDirs(agentId),
      agy_app_data_dir: this.hub.effectiveAgyAppDataDir(agentId),
      ...(this.hub.effectiveAgyTransport(agentId) !== undefined
        ? { agy_transport: this.hub.effectiveAgyTransport(agentId) }
        : {}),
      ...(this.hub.effectiveCodexDesktopBridge(agentId) !== undefined
        ? { codex_desktop_bridge: this.hub.effectiveCodexDesktopBridge(agentId) }
        : {}),
      auto_title: this.hub.effectiveAutoTitle(agentId),
      proxy: proxyConfigToWire(this.effectiveProxyOf(agentId)),
      updated_at: config?.updatedAt ?? null,
    };
  }

  private async list_(force: boolean) {
    const scan = await this.hub.scan(force);
    const ids = this.hub.knownAgentIds();
    const ccApps = [...new Set(ids.map((id) => ccSwitchAppOf(id)).filter((a): a is CcSwitchApp => a !== undefined))];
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

  private async infoNow(agentId: string) {
    return this.infoOf(
      agentId,
      this.hub.lastScanEntries().length > 0 ? this.hub.lastScanEntries() : await this.hub.scan(false),
    );
  }

  // ── Listing ────────────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "List every known agent (catalog and custom) with its installation state from the 30s scan cache, process status, sleeping flag, restart_required and last error. Never returns environment values.",
    output: AgentsListResponseSchema,
  })
  async list(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.list_(false);
  }

  @stream({
    description:
      "Stream agent state: a full snapshot first, then an upsert for each agent whose status, settings or enabled flag changes.",
    output: AgentsEventSchema,
  })
  async *watch(ctx: RpcContext) {
    this.assertAllowed(ctx);
    if (ctx.signal.aborted) return;
    const pending: string[] = [];
    let notify: (() => void) | null = null;
    const unsubscribe = this.hub.subscribeRuntime((agentId) => {
      if (pending.length >= MAX_AGENTS_WATCH_QUEUE) {
        pending.shift();
      }
      pending.push(agentId);
      const fn = notify;
      notify = null;
      fn?.();
    });
    const onAbort = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const first = await this.list_(false);
      yield { type: "snapshot" as const, agents: first.agents };
      while (!ctx.signal.aborted) {
        const next = pending.shift();
        if (next === undefined) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
          continue;
        }
        if (!this.hub.isKnownAgent(next)) {
          const snapshot = await this.list_(false);
          yield { type: "snapshot" as const, agents: snapshot.agents };
          continue;
        }
        yield { type: "upsert" as const, agent: this.infoOf(next, this.hub.lastScanEntries()) };
      }
    } finally {
      unsubscribe();
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }

  @mutates({
    description:
      "Scan the device again for installed agents, bypassing the 30s cache, and return the list. Looks for programs and asks them for --version; never launches an agent.",
    idempotent: true,
    output: AgentsListResponseSchema,
  })
  async refresh_scan(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.list_(true);
  }

  @mutates({
    description:
      "Refresh the session list of running agents (all, or one agent_id) into the cache and push it to watchers. Wakes a sleeping device first; refreshes within 2s of the previous one are skipped.",
    idempotent: true,
    input: { agent_id: z.string().min(1).optional() },
    output: RefreshSessionsResponseSchema,
  })
  async refresh_sessions(agent_id: string | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    try {
      const targets = agent_id ? [agent_id] : this.hub.enabledAgentIds();
      if (agent_id) this.requireKnown(agent_id);
      await Promise.all(
        targets.filter((id) => this.hub.isEnabled(id)).map((id) => this.hub.ensureStarted(id).catch(() => undefined)),
      );
      return await this.hub.refreshSessions(agent_id ? { agentId: agent_id } : {});
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Settings & Custom Agents ───────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "Read an agent's local settings: command / extra args overrides, base args, environment variable names (never values), scratch dirs, Antigravity storage dir and automatic titles where supported.",
    input: { agent_id: z.string().min(1) },
    output: AgentSettingsSchema,
  })
  async get_settings(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.settingsOf(agent_id);
  }

  @mutates({
    description:
      "Change an agent's local settings. command / args / scratch_dirs / agy_app_data_dir / auto_title use null to clear to defaults. env_set adds or replaces variables and env_remove deletes names (values are write-only). Launch-affecting changes mark restart_required, or restart the running process when restart_if_running is true.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      name: z.string().min(1).max(80).optional(),
      command: z.string().min(1).nullable().optional(),
      args: z.array(z.string()).nullable().optional(),
      env_set: z.record(z.string(), z.string()).optional(),
      env_remove: z.array(z.string()).optional(),
      restart_if_running: z.boolean().optional(),
      scratch_dirs: z.array(z.string()).nullable().optional(),
      agy_app_data_dir: AgyAppDataDirSchema.nullable().optional(),
      auto_title: z.boolean().nullable().optional(),
      proxy: ProxySettingsInputSchema.nullable().optional(),
      validate_command: z.boolean().optional(),
      agy_transport: AgyTransportSchema.nullable().optional(),
      codex_desktop_bridge: z.boolean().nullable().optional(),
    },
    output: AgentSettingsResultSchema,
  })
  async update_settings(
    agent_id: string,
    name: string | undefined,
    command: string | null | undefined,
    args: string[] | null | undefined,
    env_set: Record<string, string> | undefined,
    env_remove: string[] | undefined,
    restart_if_running: boolean | undefined,
    scratch_dirs: string[] | null | undefined,
    agy_app_data_dir: AgyAppDataDir | null | undefined,
    auto_title: boolean | null | undefined,
    proxy: z.infer<typeof ProxySettingsInputSchema> | null | undefined,
    validate_command: boolean | undefined,
    agy_transport: AgyTransport | null | undefined,
    codex_desktop_bridge: boolean | null | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const custom = this.customAgent(agent_id);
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
    if (!agentSupportsArgs(this.catalog, agent_id, custom) && args !== undefined && args !== null && args.length > 0) {
      throw invalid(`${agent_id} does not support custom CLI arguments`, "args_unsupported");
    }
    if (agy_app_data_dir !== undefined && agy_app_data_dir !== null && agent_id !== "antigravity") {
      throw invalid(`${agent_id} does not support agy_app_data_dir`, "agy_app_data_dir_unsupported");
    }
    if (agy_transport !== undefined && agy_transport !== null && agent_id !== "antigravity") {
      throw invalid(`${agent_id} does not support agy_transport`, "agy_transport_unsupported");
    }
    if (codex_desktop_bridge !== undefined && codex_desktop_bridge !== null && agent_id !== "codex") {
      throw invalid(`${agent_id} does not support codex_desktop_bridge`, "codex_desktop_bridge_unsupported");
    }
    if (auto_title !== undefined && this.hub.effectiveAutoTitle(agent_id) === undefined) {
      throw invalid(`${agent_id} does not support auto_title`, "auto_title_unsupported");
    }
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
        this.stateDb.upsertAgentConfig(agent_id, {
          ...(normalizedCommand !== undefined ? { command: normalizedCommand } : {}),
          ...(args !== undefined ? { args } : {}),
          ...(touchesEnv ? { env: mergeEnv(existing?.env) } : {}),
          ...(normalizedScratchDirs !== undefined ? { scratchDirs: normalizedScratchDirs } : {}),
          ...(agy_app_data_dir !== undefined ? { agyAppDataDir: agy_app_data_dir } : {}),
          ...(agy_transport !== undefined ? { agyTransport: agy_transport } : {}),
          ...(codex_desktop_bridge !== undefined ? { codexDesktopBridge: codex_desktop_bridge } : {}),
          ...(auto_title !== undefined ? { autoTitle: auto_title } : {}),
          ...(normalizedProxy !== undefined ? { proxy: normalizedProxy } : {}),
        });
      }
      if (normalizedCommand !== undefined || (agent_id === "dsh" && (args !== undefined || touchesEnv))) {
        clearBadExecutableCache();
        this.cacheDb.invalidateAgentsScan();
        this.installUpdates.invalidateAgentUpdate(agent_id);
        if (validate_command === true) {
          await this.hub.scan(true).catch(() => undefined);
        }
      }
      if (normalizedScratchDirs !== undefined) {
        this.hub.pruneAutoScratchProjects();
      }
      if (agy_app_data_dir !== undefined) {
        this.hub.applyAgyAppDataDir(agent_id);
      }
      const launchChanged =
        command !== undefined ||
        args !== undefined ||
        touchesEnv ||
        normalizedProxy !== undefined ||
        agy_transport !== undefined ||
        codex_desktop_bridge !== undefined;
      if (touchesEnv || normalizedProxy !== undefined) this.usage.invalidate(agent_id);
      const outcome = launchChanged
        ? await this.hub.onAgentSettingsChanged(agent_id, { restartIfRunning: restart_if_running === true })
        : { restart_required: false, restarted: false };
      if (
        launchChanged ||
        name !== undefined ||
        normalizedScratchDirs !== undefined ||
        agy_app_data_dir !== undefined ||
        auto_title !== undefined
      ) {
        this.hub.notifyAgentChanged(agent_id);
      }
      return { settings: this.settingsOf(agent_id), ...outcome };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Add a custom agent that speaks ACP (adapted to AAP) or native AAP over stdio. The agent_id becomes part of composite session ids, so it must be new, without ':'. It starts disabled unless enabled is true.",
    input: {
      agent_id: z.string().min(1).max(64),
      name: z.string().min(1).max(80),
      protocol: AgentProtocolSchema,
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      enabled: z.boolean().optional(),
      proxy: ProxySettingsInputSchema.nullable().optional(),
    },
    output: AgentInfoSchema,
  })
  async add_custom(
    agent_id: string,
    name: string,
    protocol: "acp" | "aap",
    command: string,
    args: string[] | undefined,
    env: Record<string, string> | undefined,
    enabled: boolean | undefined,
    proxy: z.infer<typeof ProxySettingsInputSchema> | null | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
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

  @mutates({
    description:
      "Remove a custom agent for good: stop its process, delete its settings and forget its sessions on this device. Built-in agents cannot be removed.",
    destructive: true,
    input: { agent_id: z.string().min(1) },
    output: RemoveCustomAgentResponseSchema,
  })
  async remove_custom(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    if (!this.customAgent(agent_id)) {
      if (findCatalogAgent(this.catalog, agent_id)) throw invalid("built-in agents cannot be removed", "builtin_agent");
      return { agent_id, removed: false };
    }
    await this.hub.dropRuntime(agent_id);
    this.hub.purgeAgentSessions(agent_id);
    const removed = this.stateDb.removeCustomAgent(agent_id);
    await this.hub.onAgentSettingsChanged(agent_id);
    if (removed) {
      this.hub.notifyAgentChanged(agent_id);
    }
    return { agent_id, removed };
  }

  // ── Process lifecycle ──────────────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Enable an agent: persist the flag and start its process in the background. Answers at once with status `starting`; follow `watch` (or list again) for `running` or `error` with `last_error`.",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: AgentInfoSchema,
  })
  async enable(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    await this.hub.enableAgentSoon(agent_id);
    return this.infoNow(agent_id);
  }

  @mutates({
    description:
      "Disable an agent: persist the flag, stop its process and clear its cached session list (sessions come back when it is enabled again).",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: AgentInfoSchema,
  })
  async disable(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    await this.hub.disableAgent(agent_id);
    return this.infoNow(agent_id);
  }

  @mutates({
    description:
      "Restart an enabled agent: stop the process (freeing its in-memory timelines) and start it with the current settings.",
    input: { agent_id: z.string().min(1) },
    output: AgentInfoSchema,
  })
  async restart(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    try {
      await this.hub.restartAgent(agent_id);
    } catch (err) {
      throw toMeshError(err);
    }
    return this.infoNow(agent_id);
  }

  // ── Install & Update (delegated to AgentInstallUpdateController) ───────────────────────────────────────────────

  @mutates({
    description:
      "Install a built-in agent with one of the catalog's install commands for this platform (method id, default: the preferred one). Commands come from the catalog, never from the client, and honor the device's service proxy. Runs to completion in the background on the device even if the caller disconnects, streaming progress via `watch`, and returns the end of its output.",
    input: { agent_id: z.string().min(1), method: z.enum(["script", "npm", "brew", "winget", "uv"]).optional() },
    output: InstallAgentResponseSchema,
  })
  async install(agent_id: string, method: AgentInstallMethod["id"] | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.installUpdates.install(agent_id, method, ctx.signal);
  }

  @query({
    description:
      "Check for available updates for installed built-in agents (all installed agents when agent_id is omitted). Results are cached on the device for 6 hours unless force is true; network probes honor the device's service proxy.",
    input: {
      agent_id: z.string().min(1).optional(),
      force: z.boolean().optional(),
    },
    output: CheckAgentUpdatesResponseSchema,
  })
  async check_updates(agent_id: string | undefined, force: boolean | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.installUpdates.checkUpdates(agent_id, force, ctx.signal);
  }

  @mutates({
    description:
      "One-click update an installed built-in agent using its detected package manager or native updater (honoring the device's service proxy), rescan its version, and restart it if it was running.",
    input: { agent_id: z.string().min(1) },
    output: UpdateAgentResponseSchema,
  })
  async update(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.installUpdates.update(agent_id, ctx.signal);
  }

  // ── Auth (delegated to AgentAuthController) ────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Sign in to an agent. With a method id of the agent (from aap.v1.Agents/get_agents) it authenticates through the agent; with 'aa:program' (or when the agent offers none and the catalog knows its login command) it returns the terminal command to run on the device.",
    input: {
      agent_id: z.string().min(1),
      method_id: z.string().min(1).optional(),
      input: z.record(z.string(), z.string()).optional(),
    },
    output: SignInResultSchema,
  })
  async sign_in(
    agent_id: string,
    method_id: string | undefined,
    input: Record<string, string> | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    return this.auth.signIn(agent_id, method_id, input, ctx.signal);
  }

  @mutates({
    description: "Cancel an in-flight agent sign-in attempt on this device.",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: CancelSignInResponseSchema,
  })
  async cancel_sign_in(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.auth.cancelSignIn(agent_id);
  }

  @query({
    description:
      "Read an agent's current sign-in status on this device (read-only: never exposes tokens or secrets, and only probed on demand).",
    input: { agent_id: z.string().min(1) },
    output: AgentAuthStatusSchema,
  })
  async auth_status(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.auth.authStatus(agent_id, ctx.signal);
  }

  @mutates({
    description:
      "Sign out of an agent on this device using its native CLI logout command or ACP logout. Invalidates cached subscription usage and restarts the agent if running.",
    destructive: true,
    input: { agent_id: z.string().min(1) },
    output: SignOutResultSchema,
  })
  async sign_out(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.auth.signOut(agent_id, ctx.signal);
  }

  // ── Legacy Providers (delegated to AgentProvidersController) ───────────────────────────────────────────────────

  @query({
    description:
      "List the model providers and capabilities of a supported agent on this device, without API keys. Routed through the native Agent Configuration Engine (zero external SQLite dependency).",
    input: { agent_id: z.string().min(1) },
    output: ListProvidersResponseSchema,
  })
  async list_providers(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.providers.listProviders(agent_id);
  }

  @query({
    description:
      "List all provider bindings on this device together with each supported agent's installation, active provider, proxy state, and capabilities in a single lightweight query. Never returns API keys.",
    output: ListProviderBindingsResponseSchema,
  })
  async list_provider_bindings(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.providers.listProviderBindings();
  }

  @mutates({
    description:
      "Switch an agent's active model provider (writes the agent's real native config or launch env). Pass provider_id=null to restore native/official sign-in.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      provider_id: z.string().min(1).nullable(),
      restart_if_running: z.boolean().optional(),
    },
    output: SwitchProviderResponseSchema,
  })
  async switch_provider(
    agent_id: string,
    provider_id: string | null,
    restart_if_running: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    return this.providers.switchProvider(agent_id, provider_id, restart_if_running);
  }

  @mutates({
    description:
      "Add or edit a legacy per-agent model provider entry. Editing the currently active provider also reapplies the agent's native live config on disk. The key is write-only.",
    input: {
      agent_id: z.string().min(1),
      provider_id: z.string().min(1).optional(),
      name: z.string().min(1).max(120),
      base_url: z.string().min(1),
      api_key: z.string().min(1).optional(),
      model: z.string().optional(),
      api_format: ProviderApiFormatSchema.optional(),
      models: z.array(z.string()).optional(),
      model_specs: z.array(ProviderModelSpecSchema).optional(),
      source_provider_id: z.string().min(1).max(128).optional(),
      source_format: ProviderApiFormatSchema.optional(),
      applied_hash: z.string().min(1).max(128).optional(),
      applied_summary: AppliedBindingSummarySchema.optional(),
    },
    output: CcSwitchProviderInfoSchema,
  })
  async save_provider(
    agent_id: string,
    provider_id: string | undefined,
    name: string,
    base_url: string,
    api_key: string | undefined,
    model: string | undefined,
    api_format: ProviderApiFormat | undefined,
    models: string[] | undefined,
    model_specs: ProviderModelSpec[] | undefined,
    source_provider_id: string | undefined,
    source_format: ProviderApiFormat | undefined,
    applied_hash: string | undefined,
    applied_summary: z.infer<typeof AppliedBindingSummarySchema> | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    return this.providers.saveProvider({
      agentId: agent_id,
      providerId: provider_id,
      name,
      baseUrl: base_url,
      apiKey: api_key,
      model,
      apiFormat: api_format,
      models,
      modelSpecs: model_specs,
      sourceProviderId: source_provider_id,
      sourceFormat: source_format,
      appliedHash: applied_hash,
      appliedSummary: applied_summary,
    });
  }

  @mutates({
    description: "Remove a saved provider entry. Refuses the currently active provider.",
    destructive: true,
    input: { agent_id: z.string().min(1), provider_id: z.string().min(1) },
    output: RemoveProviderResponseSchema,
  })
  async remove_provider(agent_id: string, provider_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.providers.removeProvider(agent_id, provider_id);
  }

  // ── Native Agent Config (delegated to AgentConfigController) ───────────────────────────────────────────────────

  @query({
    description:
      "List real-time native model configuration diagnostics for all supported and read-only inspectable agents on this device (mode, active profile, masked key fingerprint, models, backup status, dead-proxy warnings). Never returns plaintext API keys.",
    input: { agent_ids: z.array(z.string().min(1)).optional() },
    output: ListAgentConfigsResponseSchema,
  })
  async list_agent_configs(agent_ids: string[] | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.nativeConfig.listAgentConfigs(agent_ids);
  }

  @query({
    description:
      "Inspect a single agent's real-time native configuration state on this device (official_auth, aa_profile, custom_external, external_proxy, or unconfigured). Never returns plaintext API keys.",
    input: { agent_id: z.string().min(1) },
    output: AgentConfigInspectionSchema,
  })
  async inspect_agent_config(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.nativeConfig.inspectAgentConfig(agent_id);
  }

  @query({
    description:
      "List device-local Model Profiles stored on this machine (endpoints, models, key fingerprints and masked previews). Never returns plaintext API keys.",
    output: ListLocalProfilesResponseSchema,
  })
  async list_local_profiles(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.nativeConfig.listLocalProfiles();
  }

  @mutates({
    description:
      "Create or update a device-local Model Profile stored privately (0600) on this machine. API keys are write-only and never returned.",
    idempotent: true,
    input: {
      id: z.string().min(1).max(120).optional(),
      name: z.string().min(1).max(120),
      default_api_key: z.string().nullable().optional(),
      endpoints: z.array(ProfileEndpointInputSchema).min(1),
      models: z.array(AgentConfigModelSpecSchema).optional(),
    },
    output: LocalProfileSummarySchema,
  })
  async upsert_local_profile(
    id: string | undefined,
    name: string,
    default_api_key: string | null | undefined,
    endpoints: ProfileEndpointInput[],
    models: AgentModelSpec[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    return this.nativeConfig.upsertLocalProfile({
      ...(id !== undefined ? { id } : {}),
      name,
      ...(default_api_key !== undefined ? { default_api_key } : {}),
      endpoints,
      ...(models !== undefined ? { models } : {}),
    });
  }

  @mutates({
    description: "Delete a device-local Model Profile by id or name.",
    destructive: true,
    input: { profile_id: z.string().min(1) },
    output: DeleteLocalProfileResponseSchema,
  })
  async delete_local_profile(profile_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.nativeConfig.deleteLocalProfile(profile_id);
  }

  @query({
    description:
      "Dry-run preview of applying a local or inline Model Profile to an agent's real native config files without modifying disk.",
    input: {
      agent_id: z.string().min(1),
      profile_id: z.string().min(1).nullable().optional(),
      profile_name: z.string().min(1).max(120).nullable().optional(),
      base_url: z.string().min(1).nullable().optional(),
      api_key: z.string().min(1).nullable().optional(),
      api_format: ProviderApiFormatSchema.nullable().optional(),
      endpoints: z.array(ProfileEndpointInputSchema).nullable().optional(),
      models: z.array(AgentConfigModelSpecSchema).nullable().optional(),
      default_model: z.string().min(1).nullable().optional(),
      vendors: z.array(ModelVendorIdSchema).nullable().optional(),
      model_ids: z.array(z.string().min(1)).nullable().optional(),
      best_only: z.boolean().optional(),
    },
    output: DiffAgentConfigResponseSchema,
  })
  async diff_agent_config(
    agent_id: string,
    profile_id: string | null | undefined,
    profile_name: string | null | undefined,
    base_url: string | null | undefined,
    api_key: string | null | undefined,
    api_format: ProviderApiFormat | null | undefined,
    endpoints: ProfileEndpointInput[] | null | undefined,
    models: AgentModelSpec[] | null | undefined,
    default_model: string | null | undefined,
    vendors: ModelVendorId[] | null | undefined,
    model_ids: string[] | null | undefined,
    best_only: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const applyInput: AgentConfigApplyInput = {
      ...(profile_id !== undefined ? { profile_id } : {}),
      ...(profile_name !== undefined ? { profile_name } : {}),
      ...(base_url !== undefined ? { base_url } : {}),
      ...(api_key !== undefined ? { api_key } : {}),
      ...(api_format !== undefined ? { api_format } : {}),
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(default_model !== undefined ? { default_model } : {}),
      ...(vendors !== undefined ? { vendors } : {}),
      ...(model_ids !== undefined ? { model_ids } : {}),
      ...(best_only !== undefined ? { best_only } : {}),
    };
    return this.nativeConfig.diffAgentConfig(agent_id, applyInput);
  }

  @mutates({
    description:
      "Atomically write direct native model configuration (endpoints, write-only API keys, vendor/model-filtered clean models, custom display names & reasoning) into an agent's real config files. Captures an immutable first-takeover backup before modifying non-AA configs and refreshes agent state.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      profile_id: z.string().min(1).nullable().optional(),
      profile_name: z.string().min(1).max(120).nullable().optional(),
      base_url: z.string().min(1).nullable().optional(),
      api_key: z.string().min(1).nullable().optional(),
      api_format: ProviderApiFormatSchema.nullable().optional(),
      endpoints: z.array(ProfileEndpointInputSchema).nullable().optional(),
      models: z.array(AgentConfigModelSpecSchema).nullable().optional(),
      default_model: z.string().min(1).nullable().optional(),
      vendors: z.array(ModelVendorIdSchema).nullable().optional(),
      model_ids: z.array(z.string().min(1)).nullable().optional(),
      best_only: z.boolean().optional(),
      restart_if_running: z.boolean().optional(),
    },
    output: ApplyAgentConfigResponseSchema,
  })
  async apply_agent_config(
    agent_id: string,
    profile_id: string | null | undefined,
    profile_name: string | null | undefined,
    base_url: string | null | undefined,
    api_key: string | null | undefined,
    api_format: ProviderApiFormat | null | undefined,
    endpoints: ProfileEndpointInput[] | null | undefined,
    models: AgentModelSpec[] | null | undefined,
    default_model: string | null | undefined,
    vendors: ModelVendorId[] | null | undefined,
    model_ids: string[] | null | undefined,
    best_only: boolean | undefined,
    restart_if_running: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const applyInput: AgentConfigApplyInput = {
      ...(profile_id !== undefined ? { profile_id } : {}),
      ...(profile_name !== undefined ? { profile_name } : {}),
      ...(base_url !== undefined ? { base_url } : {}),
      ...(api_key !== undefined ? { api_key } : {}),
      ...(api_format !== undefined ? { api_format } : {}),
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(default_model !== undefined ? { default_model } : {}),
      ...(vendors !== undefined ? { vendors } : {}),
      ...(model_ids !== undefined ? { model_ids } : {}),
      ...(best_only !== undefined ? { best_only } : {}),
    };
    return this.nativeConfig.applyAgentConfig(agent_id, applyInput, restart_if_running);
  }

  @mutates({
    description:
      "Restore a single agent (or 'all' managed/proxied agents) losslessly back to its pre-takeover original backup configuration while preserving user settings added later.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      restart_if_running: z.boolean().optional(),
    },
    output: RestoreAgentConfigResponseSchema,
  })
  async restore_agent_config(
    agent_id: string,
    restart_if_running: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    return this.nativeConfig.restoreAgentConfig(agent_id, restart_if_running);
  }

  // ── Subscription usage (delegated to AgentUsageController) ─────────────────────────────────────────────────────

  @mutates({
    description:
      "Read how much of the Claude Code / Codex / Antigravity subscription has been used (read-only: never signs in or refreshes tokens). Cached in cache.db (served immediately with detached background refresh when stale); refresh=true forces a live read.",
    idempotent: true,
    input: { agent_id: z.string().min(1), refresh: z.boolean().optional() },
    output: SubscriptionUsageResponseSchema,
  })
  async subscription_usage(agent_id: string, refresh: boolean | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.usage.queryUsage(agent_id, refresh, ctx.signal);
  }

  // ── Desktop integration (delegated to AgentDesktopIntegrationsController) ──────────────────────────────────────

  @query({
    description:
      "Inspect experimental desktop integration status for Antigravity (native Connect RPC + Sidecar plugin) or Codex (bundled Go codex-bridge + config.toml status).",
    input: { agent_id: z.string().min(1) },
    output: AgentDesktopIntegrationStatusSchema,
  })
  async get_desktop_integration_status(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.desktopIntegrations.getStatus(agent_id);
  }

  @mutates({
    description:
      "Install or update the Antigravity Desktop Sidecar plugin (`agents-anywhere`) so Antigravity native mode can attach to a running Antigravity Desktop session.",
    idempotent: true,
    input: {},
    output: InstallAgySidecarResultSchema,
  })
  async install_agy_sidecar(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.desktopIntegrations.installAgySidecar();
  }

  @mutates({
    description:
      "Install, update, or start the independent persistent background Codex Desktop Bridge service and configure ~/.codex/config.toml once with a reversible backup.",
    idempotent: true,
    input: {},
    output: InstallCodexBridgeResultSchema,
  })
  async install_codex_bridge(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.desktopIntegrations.installCodexBridge();
  }

  @mutates({
    description:
      "Restore ~/.codex/config.toml from the saved backup, stop and uninstall the persistent background Codex Desktop Bridge service, and clean up its service files.",
    idempotent: true,
    input: {},
    output: UninstallCodexBridgeResultSchema,
  })
  async uninstall_codex_bridge(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.desktopIntegrations.uninstallCodexBridge();
  }

  @mutates({
    description:
      "Restore ~/.codex/config.toml from the saved backup and uninstall the Codex desktop bridge service (retained for backward compatibility).",
    idempotent: true,
    input: {},
    output: RestoreCodexDesktopConfigResultSchema,
  })
  async restore_codex_desktop_config(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.desktopIntegrations.restoreCodexDesktopConfig();
  }
}
