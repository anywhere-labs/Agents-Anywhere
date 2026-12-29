/**
 * `aa.v3.Agents` MeshCall service: thin contract facade delegating all agent operations
 * through `MultiAgentAapHub`, `PluginRuntimeBridge`, and focused controllers under
 * `src/services/agents/`.
 *
 * Invariants:
 * - Client-only surface: `mcp` and `control_plane` callers are rejected via `assertAllowed`.
 * - Secret boundary: `env` values and API keys never leave the device.
 * - ZERO hardcoded Agent IDs in this file or `src/services/agents/*`.
 */

import path from "node:path";

import { MeshCallError, mutates, query, service, stream, z, type RpcContext } from "meshcall";

import {
  collaboratorForbiddenError,
  defaultResolveCaller,
  isCollaboratorCaller,
  mcpForbiddenError,
  type CallerIdentity,
} from "../common/caller.js";
import { ProxySettingsInputSchema } from "../common/proxy-schemas.js";
import type { PluginRuntimeBridge } from "../plugin-host/bridge.js";
import type { CacheDb } from "../storage/cache-db.js";
import type { AgyAppDataDir, AgyTransport, StateDb } from "../storage/state-db.js";
import type {
  AgentConfigApplyInput,
  AgentConfigEngine,
  AgentModelSpec,
  ModelVendorId,
  ProfileEndpointInput,
} from "../runtime/agent-config/index.js";
import type { AgentInstallMethod, AgentPlatform, CatalogAgent } from "../runtime/agents/agent-catalog.js";
import type { CcSwitchStore, ProviderApiFormat, ProviderModelSpec } from "../runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../runtime/agents/multi-agent-aap-hub.js";
import { AgentsAuthUsageController } from "./agents/agents-auth-usage-controller.js";
import { AgentsInstallJobsController } from "./agents/agents-install-jobs.js";
import { AgentsPluginsController, MAX_AGENT_ICONS_BATCH } from "./agents/agents-plugins-controller.js";
import { AgentsProviderController } from "./agents/agents-provider-controller.js";
import { AgentsSettingsController } from "./agents/agents-settings-controller.js";
import { AgentServiceHubAccessor } from "./agents/hub-accessor.js";
import {
  AgentAuthStatusSchema, AgentConfigApplyInputFields, AgentConfigInspectionSchema,
  AgentConfigModelSpecSchema, AgentDesktopIntegrationStatusSchema, AgentInfoSchema,
  AgentProtocolSchema, AgentSettingsResultSchema, AgentSettingsSchema, AgentsEventSchema,
  AgentsListResponseSchema, AgyAppDataDirSchema, AgyTransportSchema, AppliedBindingSummarySchema,
  ApplyAgentConfigResponseSchema, CancelSignInResponseSchema, CcSwitchProviderInfoSchema,
  CheckAgentUpdatesResponseSchema, DeleteLocalProfileResponseSchema, DiffAgentConfigResponseSchema,
  ExitSafeModeResponseSchema, GetAgentIconsResponseSchema, InstallAgentResponseSchema,
  InstallAgySidecarResultSchema, InstallCodexBridgeResultSchema, ListAgentConfigsResponseSchema,
  ListLocalProfilesResponseSchema, ListPluginsResponseSchema, ListProviderBindingsResponseSchema,
  ListProvidersResponseSchema, LocalProfileSummarySchema, MAX_AGENTS_WATCH_QUEUE,
  PluginActionResultSchema, PluginMutationResponseSchema, ProfileEndpointInputSchema,
  ProviderApiFormatSchema, ProviderModelSpecSchema, RefreshSessionsResponseSchema,
  RemoveCustomAgentResponseSchema, RemoveProviderResponseSchema, RestoreAgentConfigResponseSchema,
  RestoreCodexDesktopConfigResultSchema, SignInResultSchema, SignOutResultSchema,
  SubscriptionUsageResponseSchema, SwitchProviderResponseSchema, UninstallCodexBridgeResultSchema,
  UninstallPluginResponseSchema, UpdateAgentResponseSchema, platformOf, toMeshError,
  type AgentInstallJobInfo, type AgentsServiceOptions,
} from "./agents/schemas.js";
import {
  forwardLegacyDesktopAction,
  forwardLegacyDesktopStatus,
  type LegacyIntegrationDispatchCtx,
} from "./legacy-agent-settings-compat.js";

export * from "./agents/schemas.js";

function envToRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

@service("aa.v3.Agents", {
  targeted: true,
  description:
    "Device-level agent operations: installation scan, local agent settings (`state.db`), enable / disable / restart of agent processes, custom agents (ACP or native AAP), install and sign-in, CC Switch providers and subscription usage. Never exposes environment values or provider keys.",
})
export class AgentsService {
  private readonly hub: MultiAgentAapHub;
  private readonly hubAccess: AgentServiceHubAccessor;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly explicitCatalog: readonly CatalogAgent[] | undefined;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;
  private readonly platform: AgentPlatform;
  private readonly now: () => number;

  private readonly installJobsCtrl: AgentsInstallJobsController;
  private readonly providers: AgentsProviderController;
  private readonly settingsController: AgentsSettingsController;
  private readonly authUsage: AgentsAuthUsageController;
  private readonly pluginsController: AgentsPluginsController;

  constructor(options: AgentsServiceOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.explicitCatalog = options.catalog;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
    this.platform = options.platform ?? platformOf();
    this.now = options.now ?? Date.now;

    this.hubAccess = new AgentServiceHubAccessor({
      hub: this.hub,
      stateDb: this.stateDb,
      ...(options.pluginBridge ? { externalBridge: options.pluginBridge } : {}),
      ...(this.explicitCatalog ? { explicitCatalog: this.explicitCatalog } : {}),
      ...(options.detectSystemProxy ? { detectSystemProxy: options.detectSystemProxy } : {}),
      platform: this.platform,
      ...(options.env ? { env: options.env } : {}),
    });

    const getBridge = () => this.bridge();
    this.authUsage = new AgentsAuthUsageController({
      hub: this.hub,
      hubAccess: this.hubAccess,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      getBridge,
      ...(this.explicitCatalog ? { explicitCatalog: this.explicitCatalog } : {}),
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      ...(this.ccSwitch ? { ccSwitch: this.ccSwitch } : {}),
      ...(options.usageReader ? { customUsageReader: options.usageReader } : {}),
      ...(options.authStatusReader ? { customAuthStatusReader: options.authStatusReader } : {}),
      ...(options.signOutRunner ? { customSignOutRunner: options.signOutRunner } : {}),
      now: this.now,
    });

    this.installJobsCtrl = new AgentsInstallJobsController({
      hub: this.hub,
      hubAccess: this.hubAccess,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      getBridge,
      ...(this.explicitCatalog ? { explicitCatalog: this.explicitCatalog } : {}),
      ...(options.installRunner ? { installRunner: options.installRunner } : {}),
      ...(options.managedNpmRunner ? { managedNpmRunner: options.managedNpmRunner } : {}),
      ...(options.updateChecker ? { updateChecker: options.updateChecker } : {}),
      ...(options.detectSystemProxy ? { detectSystemProxy: options.detectSystemProxy } : {}),
      platform: this.platform,
      ...(options.env ? { env: options.env } : {}),
      now: this.now,
      windowsUpdateSettleMs: options.windowsUpdateSettleMs ?? 400,
      windowsUpdateRetryDelayMs: options.windowsUpdateRetryDelayMs ?? 1200,
      ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    });

    this.providers = new AgentsProviderController({
      hub: this.hub,
      hubAccess: this.hubAccess,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      getBridge,
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      ...(this.ccSwitch ? { ccSwitch: this.ccSwitch } : {}),
      invalidateUsage: (id) => this.authUsage.invalidateUsage(id),
      requireKnown: (id) => this.requireKnown(id),
    });

    this.settingsController = new AgentsSettingsController({
      hub: this.hub,
      hubAccess: this.hubAccess,
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      ...(this.ccSwitch ? { ccSwitch: this.ccSwitch } : {}),
      installJobs: this.installJobsCtrl,
      providers: this.providers,
      platform: this.platform,
      invalidateUsage: (id) => this.authUsage.invalidateUsage(id),
    });

    this.pluginsController = new AgentsPluginsController({
      dataDir: options.dataDir ?? path.dirname(this.stateDb.dbPath),
      hub: this.hub,
      hubAccess: this.hubAccess,
      cacheDb: this.cacheDb,
      getBridge,
    });
  }

  /** @internal Live detached install job map exposed for synchronous test observation. */
  get installJobs(): Map<string, AgentInstallJobInfo> {
    return this.installJobsCtrl.installJobs;
  }

  private bridge(): PluginRuntimeBridge {
    return this.hubAccess.getBridge();
  }

  private assertAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") throw mcpForbiddenError("aa.v3.Agents");
    this.hub.noteActivity();
    return caller;
  }

  private assertOwnerAllowed(ctx: RpcContext, methodName: string): CallerIdentity {
    const caller = this.assertAllowed(ctx);
    if (isCollaboratorCaller(caller)) throw collaboratorForbiddenError("aa.v3.Agents", methodName);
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

  private async infoNow(agentId: string) {
    const scan =
      this.hub.lastScanEntries().length > 0 ? this.hub.lastScanEntries() : await this.hub.scan(false);
    return this.settingsController.infoOf(agentId, scan);
  }

  private legacyDispatchCtx(): LegacyIntegrationDispatchCtx {
    return {
      bridge: this.bridge(),
      requireKnown: (id) => this.requireKnown(id),
      getEnv: (id) => envToRecord(this.hubAccess.effectiveAgentEnv(id)),
      getSettings: (id) => this.hubAccess.effectivePluginSettings(id),
      invoke: async (agentId, actionId) => {
        const result = await this.pluginsController.invokeAgentAction(agentId, actionId, undefined);
        if (!result.ok) throw new MeshCallError("internal", "Plugin action failed", { retryable: false });
        return result.data;
      },
    };
  }

  // ── Listing ────────────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "List every known agent (catalog and custom) with its installation state from the 30s scan cache, process status, sleeping flag, restart_required and last error. Never returns environment values.",
    output: AgentsListResponseSchema,
  })
  async list(ctx: RpcContext) {
    const caller = this.assertAllowed(ctx);
    return this.settingsController.list(false, caller);
  }

  @stream({
    description:
      "Stream agent state: a full snapshot first, then an upsert for each agent whose status, settings or enabled flag changes.",
    output: AgentsEventSchema,
  })
  async *watch(ctx: RpcContext) {
    const caller = this.assertAllowed(ctx);
    if (ctx.signal.aborted) return;
    const pending: string[] = [];
    let notify: (() => void) | null = null;
    const unsubscribe = this.hub.subscribeRuntime((agentId) => {
      if (pending.length >= MAX_AGENTS_WATCH_QUEUE) pending.shift();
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
      const first = await this.settingsController.list(false, caller);
      yield { type: "snapshot" as const, agents: first.agents };
      while (!ctx.signal.aborted) {
        const next = pending.shift();
        if (next === undefined) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
          continue;
        }
        if (next === "__catalog_changed__" || !this.hub.isKnownAgent(next)) {
          const snapshot = await this.settingsController.list(false, caller);
          yield { type: "snapshot" as const, agents: snapshot.agents };
          continue;
        }
        yield {
          type: "upsert" as const,
          agent: this.settingsController.infoOf(next, this.hub.lastScanEntries()),
        };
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
    const caller = this.assertAllowed(ctx);
    return this.settingsController.list(true, caller);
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
        targets
          .filter((id) => this.hub.isEnabled(id))
          .map((id) => this.hub.ensureStarted(id).catch(() => undefined)),
      );
      return await this.hub.refreshSessions(agent_id ? { agentId: agent_id } : {});
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Settings & Custom agents ───────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "Read an agent's local settings: command / extra args overrides, base args, environment variable names (never values), scratch dirs, declarative plugin settings (write-only secrets omitted), actions, and addon status.",
    input: { agent_id: z.string().min(1) },
    output: AgentSettingsSchema,
  })
  async get_settings(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.settingsController.settingsOf(agent_id, { includeAddonStatus: true });
  }

  @mutates({
    description:
      "Change an agent's local settings including declarative plugin settings (secret fields are write-only; null clears). Launch-affecting changes mark restart_required or restart when restart_if_running is true.",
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
      settings: z.record(z.string(), z.unknown()).optional(),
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
    settings: Record<string, unknown> | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.settingsController.updateSettings({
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
      settings,
    });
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
    return this.settingsController.addCustom({
      agent_id,
      name,
      protocol,
      command,
      args,
      env,
      enabled,
      proxy,
    });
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
    return this.settingsController.removeCustom(agent_id);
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

  // ── Install, update & auth ─────────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Install a built-in agent with one of the catalog's install commands for this platform (method id, default: the preferred one). Commands come from the catalog, never from the client, and honor the device's service proxy. Runs to completion in the background on the device even if the caller disconnects, streaming progress via `watch`, and returns the end of its output.",
    input: { agent_id: z.string().min(1), method: z.enum(["script", "npm", "brew", "winget", "uv"]).optional() },
    output: InstallAgentResponseSchema,
  })
  async install(agent_id: string, method: AgentInstallMethod["id"] | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.installJobsCtrl.install(agent_id, method, ctx.signal);
  }

  @query({
    description:
      "Check for available updates for installed built-in agents (all installed agents when agent_id is omitted). Results are cached on the device for 6 hours unless force is true; network probes honor the device's service proxy.",
    input: { agent_id: z.string().min(1).optional(), force: z.boolean().optional() },
    output: CheckAgentUpdatesResponseSchema,
  })
  async check_updates(agent_id: string | undefined, force: boolean | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    if (agent_id) this.requireKnown(agent_id);
    return this.installJobsCtrl.checkUpdates(agent_id, force, ctx.signal);
  }

  @mutates({
    description:
      "One-click update an installed built-in agent using its detected package manager or native updater (honoring the device's service proxy), rescan its version, and restart it if it was running.",
    input: { agent_id: z.string().min(1) },
    output: UpdateAgentResponseSchema,
  })
  async update(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.installJobsCtrl.update(agent_id, ctx.signal);
  }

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
    this.requireKnown(agent_id);
    return this.authUsage.signIn(agent_id, method_id, input, ctx.signal);
  }

  @mutates({
    description: "Cancel an in-flight agent sign-in attempt on this device.",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: CancelSignInResponseSchema,
  })
  async cancel_sign_in(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.authUsage.cancelSignIn(agent_id);
  }

  @query({
    description:
      "Read an agent's current sign-in status on this device (read-only: never exposes tokens or secrets, and only probed on demand).",
    input: { agent_id: z.string().min(1) },
    output: AgentAuthStatusSchema,
  })
  async auth_status(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.authUsage.authStatus(agent_id, ctx.signal);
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
    this.requireKnown(agent_id);
    return this.authUsage.signOut(agent_id, ctx.signal);
  }

  // ── Model providers & native config delegation ─────────────────────────────────────────────────────────────────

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
      agent_id,
      provider_id,
      name,
      base_url,
      api_key,
      model,
      api_format,
      models,
      model_specs,
      source_provider_id,
      source_format,
      applied_hash,
      applied_summary,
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

  @query({
    description:
      "List real-time native model configuration diagnostics for all supported and read-only inspectable agents on this device (mode, active profile, masked key fingerprint, models, backup status, dead-proxy warnings). Never returns plaintext API keys.",
    input: { agent_ids: z.array(z.string().min(1)).optional() },
    output: ListAgentConfigsResponseSchema,
  })
  async list_agent_configs(agent_ids: string[] | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.providers.listAgentConfigs(agent_ids);
  }

  @query({
    description:
      "Inspect a single agent's real-time native configuration state on this device (official_auth, aa_profile, custom_external, external_proxy, or unconfigured). Never returns plaintext API keys.",
    input: { agent_id: z.string().min(1) },
    output: AgentConfigInspectionSchema,
  })
  async inspect_agent_config(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.providers.inspectAgentConfig(agent_id);
  }

  @query({
    description:
      "List device-local Model Profiles stored on this machine (endpoints, models, key fingerprints and masked previews). Never returns plaintext API keys.",
    output: ListLocalProfilesResponseSchema,
  })
  async list_local_profiles(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.providers.listLocalProfiles();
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
    return this.providers.upsertLocalProfile({ id, name, default_api_key, endpoints, models });
  }

  @mutates({
    description: "Delete a device-local Model Profile by id or name.",
    destructive: true,
    input: { profile_id: z.string().min(1) },
    output: DeleteLocalProfileResponseSchema,
  })
  async delete_local_profile(profile_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.providers.deleteLocalProfile(profile_id);
  }

  @query({
    description:
      "Dry-run preview of applying a local or inline Model Profile to an agent's real native config files without modifying disk.",
    input: AgentConfigApplyInputFields,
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
    return this.providers.diffAgentConfig(agent_id, {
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
    } satisfies AgentConfigApplyInput);
  }

  @mutates({
    description:
      "Atomically write direct native model configuration (endpoints, write-only API keys, vendor/model-filtered clean models, custom display names & reasoning) into an agent's real config files. Captures an immutable first-takeover backup before modifying non-AA configs and refreshes agent state.",
    idempotent: true,
    input: {
      ...AgentConfigApplyInputFields,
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
    return this.providers.applyAgentConfig(
      agent_id,
      {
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
      } satisfies AgentConfigApplyInput,
      restart_if_running,
    );
  }

  @mutates({
    description:
      "Restore a single agent (or 'all' managed/proxied agents) losslessly back to its pre-takeover original backup configuration while preserving user settings added later.",
    idempotent: true,
    input: { agent_id: z.string().min(1), restart_if_running: z.boolean().optional() },
    output: RestoreAgentConfigResponseSchema,
  })
  async restore_agent_config(
    agent_id: string,
    restart_if_running: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    return this.providers.restoreAgentConfig(agent_id, restart_if_running);
  }

  // ── Subscription usage & backward-compatible desktop integration RPCs ──────────────────────────────────────────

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
    return this.authUsage.subscriptionUsage(agent_id, refresh, ctx.signal);
  }

  @query({
    description:
      "Inspect experimental desktop integration status for Antigravity (native Connect RPC + Sidecar plugin) or Codex (bundled Go codex-bridge + config.toml status).",
    input: { agent_id: z.string().min(1) },
    output: AgentDesktopIntegrationStatusSchema,
  })
  async get_desktop_integration_status(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    try {
      return (await forwardLegacyDesktopStatus(this.legacyDispatchCtx(), agent_id)) as z.infer<
        typeof AgentDesktopIntegrationStatusSchema
      >;
    } catch (err) {
      throw toMeshError(err);
    }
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
    try {
      return await forwardLegacyDesktopAction<z.infer<typeof InstallAgySidecarResultSchema>>(
        this.legacyDispatchCtx(),
        "install_agy_sidecar",
      );
    } catch (err) {
      throw toMeshError(err);
    }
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
    try {
      return await forwardLegacyDesktopAction<z.infer<typeof InstallCodexBridgeResultSchema>>(
        this.legacyDispatchCtx(),
        "install_codex_bridge",
      );
    } catch (err) {
      throw toMeshError(err);
    }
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
    try {
      return await forwardLegacyDesktopAction<z.infer<typeof UninstallCodexBridgeResultSchema>>(
        this.legacyDispatchCtx(),
        "uninstall_codex_bridge",
      );
    } catch (err) {
      throw toMeshError(err);
    }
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
    try {
      return await forwardLegacyDesktopAction<z.infer<typeof RestoreCodexDesktopConfigResultSchema>>(
        this.legacyDispatchCtx(),
        "restore_codex_desktop_config",
      );
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Dynamic agent icons, plugin actions & owner-only plugin management ─────────────────────────────────────────

  @query({
    description: "Fetch compiled monochrome vector icons (AgentMark JSON) for up to 64 agents on demand.",
    input: { agent_ids: z.array(z.string().min(1)).max(MAX_AGENT_ICONS_BATCH) },
    output: GetAgentIconsResponseSchema,
  })
  async get_agent_icons(agent_ids: string[], ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.pluginsController.getAgentIcons(agent_ids);
  }

  @mutates({
    description: "Invoke a declared plugin maintenance or integration action for an agent (owner-only).",
    input: { agent_id: z.string().min(1), action_id: z.string().min(1), input: z.record(z.string(), z.unknown()).optional() },
    output: PluginActionResultSchema,
  })
  async invoke_agent_action(agent_id: string, action_id: string, input: Record<string, unknown> | undefined, ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "invoke_agent_action");
    this.requireKnown(agent_id);
    return this.pluginsController.invokeAgentAction(agent_id, action_id, input, ctx.signal);
  }

  @query({
    description: "List all built-in and third-party Agent plugins together with Plugin Host health and Safe Mode state (owner-only).",
    output: ListPluginsResponseSchema,
  })
  async list_plugins(ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "list_plugins");
    return this.pluginsController.listPlugins();
  }

  @mutates({
    description: "Install a validated third-party Agent plugin from a local directory/archive path or base64 .tgz upload (owner-only).",
    input: { source_path: z.string().min(1).optional(), archive_base64: z.string().min(1).optional(), filename: z.string().min(1).max(256).optional(), overwrite: z.boolean().optional() },
    output: PluginMutationResponseSchema,
  })
  async install_plugin(source_path: string | undefined, archive_base64: string | undefined, filename: string | undefined, overwrite: boolean | undefined, ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "install_plugin");
    return this.pluginsController.installPlugin({ source_path, archive_base64, filename, overwrite });
  }

  @mutates({
    description: "Uninstall a third-party Agent plugin and stop its agents (refuses built-in plugins; owner-only).",
    destructive: true,
    input: { plugin_id: z.string().min(1) },
    output: UninstallPluginResponseSchema,
  })
  async uninstall_plugin(plugin_id: string, ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "uninstall_plugin");
    return this.pluginsController.uninstallPlugin(plugin_id);
  }

  @mutates({
    description: "Enable a plugin and persist its enabled state across Plugin Host restarts (owner-only).",
    idempotent: true,
    input: { plugin_id: z.string().min(1) },
    output: PluginMutationResponseSchema,
  })
  async enable_plugin(plugin_id: string, ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "enable_plugin");
    return this.pluginsController.enablePlugin(plugin_id);
  }

  @mutates({
    description: "Disable a plugin, stop its agents, and persist its disabled state across Plugin Host restarts (owner-only).",
    idempotent: true,
    input: { plugin_id: z.string().min(1) },
    output: PluginMutationResponseSchema,
  })
  async disable_plugin(plugin_id: string, ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "disable_plugin");
    return this.pluginsController.disablePlugin(plugin_id);
  }

  @mutates({
    description: "Hot-reload a plugin and refresh the dynamic Agent catalog (owner-only).",
    idempotent: true,
    input: { plugin_id: z.string().min(1) },
    output: PluginMutationResponseSchema,
  })
  async reload_plugin(plugin_id: string, ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "reload_plugin");
    return this.pluginsController.reloadPlugin(plugin_id);
  }

  @mutates({
    description: "Reset Plugin Host crash counters, exit Safe Mode, and reload user plugins (owner-only).",
    idempotent: true,
    output: ExitSafeModeResponseSchema,
  })
  async exit_safe_mode(ctx: RpcContext) {
    this.assertOwnerAllowed(ctx, "exit_safe_mode");
    return this.pluginsController.exitSafeMode();
  }
}
