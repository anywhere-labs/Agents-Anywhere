/**
 * `AgentsAuthUsageController`: handles `sign_in`, `cancel_sign_in`, `auth_status`, `sign_out`,
 * and `subscription_usage` for `AgentsService`, routing all agent-specific auth/usage logic
 * through `PluginRuntimeBridge` (ZERO hardcoded Agent IDs).
 */

import { MeshCallError } from "meshcall";

import { inheritedEnv } from "../../common/child-env.js";
import { resolveSpawnCommand } from "../../common/executable.js";
import { applyAgentProxyEnv, detectSystemProxy } from "../../common/network-proxy.js";
import type { PluginRuntimeBridge } from "../../plugin-host/bridge.js";
import type { AgentUsageSnapshot } from "../../plugin-sdk/index.js";
import type { AgentConfigEngine } from "../../runtime/agent-config/index.js";
import type {
  ActiveAgentProviderHint,
  AgentAuthStatus,
  ReadAgentAuthStatusOptions,
  RunAgentSignOutOptions,
} from "../../runtime/agents/agent-auth.js";
import type { CatalogAgent } from "../../runtime/agents/agent-catalog.js";
import type { CcSwitchApp, CcSwitchStore } from "../../runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { SubscriptionUsage, UsageAgent } from "../../runtime/agents/subscription-usage.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { StateDb } from "../../storage/state-db.js";
import type { AgentServiceHubAccessor } from "./hub-accessor.js";
import {
  USAGE_NON_OK_TTL_MS,
  USAGE_TTL_MS,
  awaitWithSignal,
  invalid,
  toMeshError,
} from "./schemas.js";

function envToRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface AgentsAuthUsageControllerOptions {
  readonly hub: MultiAgentAapHub;
  readonly hubAccess: AgentServiceHubAccessor;
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly getBridge: () => PluginRuntimeBridge;
  readonly explicitCatalog?: readonly CatalogAgent[];
  readonly agentConfig?: AgentConfigEngine;
  readonly ccSwitch?: CcSwitchStore;
  readonly customUsageReader?: (agent: UsageAgent) => Promise<SubscriptionUsage>;
  readonly customAuthStatusReader?: (options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>;
  readonly customSignOutRunner?: (
    options: RunAgentSignOutOptions,
  ) => Promise<{ message: string | null }>;
  readonly now: () => number;
}

export class AgentsAuthUsageController {
  private readonly hub: MultiAgentAapHub;
  private readonly hubAccess: AgentServiceHubAccessor;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly getBridge: () => PluginRuntimeBridge;
  private readonly explicitCatalog: readonly CatalogAgent[] | undefined;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly customUsageReader:
    | ((agent: UsageAgent) => Promise<SubscriptionUsage>)
    | undefined;
  private readonly customAuthStatusReader:
    | ((options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>)
    | undefined;
  private readonly customSignOutRunner:
    | ((options: RunAgentSignOutOptions) => Promise<{ message: string | null }>)
    | undefined;
  private readonly now: () => number;

  private readonly signingIn = new Map<string, AbortController>();
  private readonly inflightUsage = new Map<
    string,
    { generation: number; promise: Promise<SubscriptionUsage> }
  >();
  private readonly usageGeneration = new Map<string, number>();

  constructor(options: AgentsAuthUsageControllerOptions) {
    this.hub = options.hub;
    this.hubAccess = options.hubAccess;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.getBridge = options.getBridge;
    this.explicitCatalog = options.explicitCatalog;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.customUsageReader = options.customUsageReader;
    this.customAuthStatusReader = options.customAuthStatusReader;
    this.customSignOutRunner = options.customSignOutRunner;
    this.now = options.now;
  }

  invalidateUsage(agentId: string): void {
    this.usageGeneration.set(agentId, (this.usageGeneration.get(agentId) ?? 0) + 1);
    this.inflightUsage.delete(agentId);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  async signIn(
    agentId: string,
    methodId: string | undefined,
    input: Record<string, string> | undefined,
    signal: AbortSignal,
  ) {
    const manifest = this.hubAccess.manifestOf(agentId);
    const loginArgs = manifest?.loginArgs;
    const wantsProgram = methodId === "aa:program" || (methodId === undefined && loginArgs !== undefined);
    try {
      if (wantsProgram) {
        if (!loginArgs) throw invalid(`${agentId} has no sign-in command`, "no_login_command");
        await this.hub.scan(false);
        const program = this.hubAccess.resolveProgramForLogin(agentId);
        const resolved = resolveSpawnCommand(program, [...loginArgs]);
        if (!resolved.windowsVerbatimArguments) {
          return { status: "terminal" as const, terminal: { command: resolved.file, args: resolved.args } };
        }
        return { status: "terminal" as const, terminal: { command: program, args: [...loginArgs] } };
      }
      if (!methodId) throw invalid("method_id is required", "method_required");
      await this.hub.ensureStarted(agentId);
      this.signingIn.get(agentId)?.abort();
      const controller = new AbortController();
      this.signingIn.set(agentId, controller);
      const onRpcAbort = () => controller.abort();
      signal.addEventListener("abort", onRpcAbort, { once: true });
      try {
        const authPromise = this.hub.authenticate(
          { agent: agentId, method_id: methodId, ...(input ? { input } : {}) },
          { signal: controller.signal },
        );
        const result = await new Promise<Awaited<typeof authPromise>>((resolve, reject) => {
          const onCancel = () => {
            reject(
              new MeshCallError("cancelled", "Sign-in cancelled", {
                retryable: false,
                details: { reason: "sign_in_cancelled" },
              }),
            );
          };
          if (controller.signal.aborted) {
            onCancel();
            return;
          }
          controller.signal.addEventListener("abort", onCancel, { once: true });
          authPromise.then(
            (res) => {
              controller.signal.removeEventListener("abort", onCancel);
              resolve(res);
            },
            (err) => {
              controller.signal.removeEventListener("abort", onCancel);
              reject(err);
            },
          );
        });
        this.invalidateUsage(agentId);
        return result.status === "authenticated"
          ? {
              status: "authenticated" as const,
              ...(result.account_label ? { account_label: result.account_label } : {}),
            }
          : {
              status: "pending_external" as const,
              ...(result.url ? { url: result.url } : {}),
              ...(result.user_code ? { user_code: result.user_code } : {}),
              ...(result.instructions ? { instructions: result.instructions } : {}),
            };
      } catch (err) {
        if (controller.signal.aborted) {
          throw new MeshCallError("cancelled", "Sign-in cancelled", {
            retryable: false,
            details: { reason: "sign_in_cancelled" },
          });
        }
        throw err;
      } finally {
        signal.removeEventListener("abort", onRpcAbort);
        if (this.signingIn.get(agentId) === controller) this.signingIn.delete(agentId);
      }
    } catch (err) {
      throw toMeshError(err);
    }
  }

  cancelSignIn(agentId: string) {
    const controller = this.signingIn.get(agentId);
    if (!controller) return { agent_id: agentId, cancelled: false };
    this.signingIn.delete(agentId);
    controller.abort();
    return { agent_id: agentId, cancelled: true };
  }

  async authStatus(agentId: string, signal: AbortSignal) {
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanEntry = scan.find((e) => e.agent_id === agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    const custom =
      this.hubAccess.manifestOf(agentId) === undefined ? this.stateDb.getCustomAgent(agentId) : null;
    const program = config?.command ?? custom?.command ?? scanEntry?.program ?? null;
    const env = custom?.env ?? config?.env ?? undefined;
    const installed = Boolean(scanEntry?.installed || config?.command);

    const cachedUsageRow = this.cacheDb.getSubscriptionUsage<SubscriptionUsage>(agentId);
    const cachedUsageTtl = cachedUsageRow?.data.status === "ok" ? USAGE_TTL_MS : USAGE_NON_OK_TTL_MS;
    const cachedUsage =
      cachedUsageRow && this.now() - Date.parse(cachedUsageRow.updatedAt) < cachedUsageTtl
        ? cachedUsageRow.data
        : undefined;

    let activeProvider: ActiveAgentProviderHint | null = null;
    if (this.agentConfig) {
      const hint = this.agentConfig.authHintForAgent(agentId);
      if (hint?.active) {
        activeProvider = { name: hint.label ?? "Model Profile", hasKey: true, official: false };
      }
    } else {
      const ccApp = this.hubAccess.manifestOf(agentId)?.capabilities?.ccSwitchAppType as
        | CcSwitchApp
        | null
        | undefined;
      if (ccApp && this.ccSwitch) {
        try {
          const cur = this.ccSwitch.list(ccApp).providers.find((p) => p.current);
          if (cur) activeProvider = { name: cur.name, hasKey: cur.hasKey, official: cur.official };
        } catch {
          activeProvider = null;
        }
      }
    }

    try {
      if (this.customAuthStatusReader) {
        const syntheticAgent = this.explicitCatalog?.find((c) => c.id === agentId);
        return await this.customAuthStatusReader({
          agentId,
          ...(syntheticAgent ? { catalogAgent: syntheticAgent } : {}),
          installed,
          program,
          env,
          activeProvider,
          runtimeDescriptor: this.hub.lastDescriptor(agentId),
          cachedUsage,
          ...(this.hubAccess.supportsUsage(agentId)
            ? { readUsage: () => this.fetchUsageDetached(agentId) }
            : {}),
          signal,
        });
      }
      if (custom) {
        const runtimeAuth = this.hub.lastDescriptor(agentId)?.auth;
        return {
          agent_id: agentId,
          status:
            runtimeAuth?.status === "authenticated"
              ? ("authenticated" as const)
              : runtimeAuth?.status === "unauthenticated"
                ? ("unauthenticated" as const)
                : ("unknown" as const),
          account_label: runtimeAuth?.account_label ?? null,
          auth_method: null,
          can_sign_in: Boolean(runtimeAuth?.methods?.length),
          can_sign_out: false,
          error: null,
        };
      }
      const bridge = this.getBridge();
      await bridge.ready;
      const runtimeDesc = this.hub.lastDescriptor(agentId);
      const res = await bridge.checkAuthStatus(agentId, {
        installed,
        program,
        env: envToRecord(this.hubAccess.effectiveAgentEnv(agentId)),
        settings: this.hubAccess.effectivePluginSettings(agentId),
        activeProvider,
        ...(runtimeDesc ? { runtimeDescriptor: runtimeDesc as unknown as Record<string, unknown> } : {}),
        ...(cachedUsage ? { cachedUsage: cachedUsage as unknown as Record<string, unknown> } : {}),
        signal,
      });
      return {
        agent_id: agentId,
        status: res.status ?? (res.authenticated ? "authenticated" : "unauthenticated"),
        account_label: res.account ?? null,
        auth_method: res.authMethod ?? null,
        can_sign_in:
          res.canSignIn ?? Boolean(this.hubAccess.manifestOf(agentId)?.capabilities?.supportsLogin),
        can_sign_out: installed && (res.canSignOut ?? this.hubAccess.canSignOut(agentId)),
        error: res.detail ?? null,
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async signOut(agentId: string, signal: AbortSignal) {
    if (!this.hubAccess.canSignOut(agentId)) {
      throw new MeshCallError("failed_precondition", `${agentId} does not support sign-out`, {
        retryable: false,
        details: { reason: "sign_out_unsupported", agent_id: agentId },
      });
    }
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanEntry = scan.find((e) => e.agent_id === agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    const program = config?.command ?? scanEntry?.program ?? null;
    try {
      let message: string | null = null;
      if (this.customSignOutRunner) {
        const syntheticAgent = this.explicitCatalog?.find((c) => c.id === agentId);
        const manifest = this.hubAccess.manifestOf(agentId);
        const res = await this.customSignOutRunner({
          agentId,
          ...(syntheticAgent ? { catalogAgent: syntheticAgent } : {}),
          program,
          env: config?.env ?? undefined,
          ...(manifest && !manifest.logoutArgs?.length
            ? {
                acpLogout: async (sig) => {
                  await this.hub.ensureStarted(agentId);
                  await this.hub.authenticate(
                    { agent: agentId, method_id: "logout" },
                    { ...(sig ? { signal: sig } : {}) },
                  );
                },
              }
            : {}),
          signal,
        });
        message = res.message;
      } else {
        const bridge = this.getBridge();
        await bridge.ready;
        const res = await bridge.signOutAgent(agentId, {
          program,
          env: envToRecord(this.hubAccess.effectiveAgentEnv(agentId)),
          settings: this.hubAccess.effectivePluginSettings(agentId),
          signal,
        });
        message = res.detail ?? null;
      }
      this.stateDb.deleteLastSessionConfig(agentId);
      this.invalidateUsage(agentId);
      this.cacheDb.invalidateAgentCaps(agentId);
      let restarted = false;
      if (this.hub.runtimeInfo(agentId).status === "running") {
        await this.hub.restartAgent(agentId).catch(() => undefined);
        restarted = true;
      }
      this.hub.notifyAgentChanged(agentId);
      return { agent_id: agentId, signed_out: true, restarted, message };
    } catch (err) {
      const rawErr = err as { reason?: unknown; details?: { reason?: unknown } } | null | undefined;
      const reason =
        typeof rawErr?.reason === "string"
          ? rawErr.reason
          : typeof rawErr?.details?.reason === "string"
            ? rawErr.details.reason
            : undefined;
      if (reason === "sign_out_unsupported" || reason === "program_not_found") {
        throw new MeshCallError("failed_precondition", err instanceof Error ? err.message : String(err), {
          retryable: false,
          details: { reason },
        });
      }
      throw toMeshError(err);
    }
  }

  private async readUsageViaBridge(agentId: string): Promise<SubscriptionUsage> {
    if (this.customUsageReader) {
      return this.customUsageReader(agentId as UsageAgent);
    }
    const agentProxy = this.hubAccess.effectiveProxy(agentId);
    const systemProxy =
      agentProxy.mode === "system"
        ? await detectSystemProxy({ forceRefresh: true }).catch(() => ({
            httpUrl: null,
            httpsUrl: null,
            socksUrl: null,
            noProxy: null,
            source: "none" as const,
          }))
        : { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" as const };
    const cfg = this.stateDb.getAgentConfig(agentId);
    const env = applyAgentProxyEnv(inheritedEnv(), agentProxy, systemProxy, cfg?.env ?? undefined);
    const program =
      cfg?.command ??
      this.hub.lastScanEntries().find((entry) => entry.agent_id === agentId)?.program ??
      null;
    const bridge = this.getBridge();
    await bridge.ready;
    const snap: AgentUsageSnapshot = await bridge.readUsage(agentId, {
      env: envToRecord(env),
      program,
    });
    if (snap.raw && typeof snap.raw.status === "string" && Array.isArray(snap.raw.windows)) {
      return snap.raw as unknown as SubscriptionUsage;
    }
    return {
      agent: agentId as UsageAgent,
      status: snap.available ? "ok" : "error",
      ...(snap.plan ? { plan: snap.plan } : {}),
      windows: (snap.windows ?? []).map((w) => ({
        name: w.label,
        usedPercent: w.usedPercent ?? 0,
        ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
      })),
      ...(snap.summary ? { error: snap.summary } : {}),
      queriedAt: this.now(),
    };
  }

  fetchUsageDetached(agentId: string): Promise<SubscriptionUsage> {
    const gen = this.usageGeneration.get(agentId) ?? 0;
    const existing = this.inflightUsage.get(agentId);
    if (existing && existing.generation === gen) return existing.promise;
    const promise = Promise.resolve()
      .then(() => this.readUsageViaBridge(agentId))
      .catch((err): SubscriptionUsage => ({
        agent: agentId as UsageAgent,
        status: "error",
        windows: [],
        error: err instanceof Error ? err.message : String(err),
        queriedAt: this.now(),
      }))
      .then((usage) => {
        if (usage.status !== "error" && (this.usageGeneration.get(agentId) ?? 0) === gen) {
          try {
            this.cacheDb.setSubscriptionUsage(agentId, usage, null, new Date(this.now()).toISOString());
          } catch {
            // Best-effort cache write.
          }
        }
        return usage;
      })
      .finally(() => {
        const cur = this.inflightUsage.get(agentId);
        if (cur?.promise === promise) this.inflightUsage.delete(agentId);
      });
    this.inflightUsage.set(agentId, { generation: gen, promise });
    return promise;
  }

  async subscriptionUsage(agentId: string, refresh: boolean | undefined, signal: AbortSignal) {
    if (!this.hubAccess.supportsUsage(agentId)) {
      return { agent_id: agentId, supported: false, cached: false, usage: null };
    }
    const shape = (u: SubscriptionUsage) => ({
      status: u.status,
      plan: u.plan ?? null,
      windows: u.windows.map((w) => ({
        name: w.name,
        used_percent: w.usedPercent,
        resets_at: w.resetsAt ?? null,
      })),
      extra: u.extra
        ? {
            enabled: u.extra.enabled,
            monthly_limit: u.extra.monthlyLimit ?? null,
            used: u.extra.used ?? null,
            currency: u.extra.currency ?? null,
          }
        : null,
      credits: u.credits ?? null,
      error: u.error ?? null,
      queried_at: u.queriedAt,
    });
    if (!refresh) {
      const cached = this.cacheDb.getSubscriptionUsage<SubscriptionUsage>(agentId);
      if (cached) {
        const ttlMs = cached.data.status === "ok" ? USAGE_TTL_MS : USAGE_NON_OK_TTL_MS;
        const ageMs = this.now() - Date.parse(cached.updatedAt);
        if (!Number.isFinite(ageMs) || ageMs >= ttlMs) {
          void this.fetchUsageDetached(agentId);
        }
        return { agent_id: agentId, supported: true, cached: true, usage: shape(cached.data) };
      }
    }
    const usage = await awaitWithSignal(this.fetchUsageDetached(agentId), signal);
    return { agent_id: agentId, supported: true, cached: false, usage: shape(usage) };
  }
}
