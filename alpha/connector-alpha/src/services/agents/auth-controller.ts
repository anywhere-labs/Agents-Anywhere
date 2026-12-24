import { MeshCallError } from "meshcall";

import { resolveSpawnCommand } from "../../common/executable.js";
import type { AgentConfigEngine } from "../../runtime/agent-config/index.js";
import {
  readAgentAuthStatus,
  runAgentSignOut,
  type ActiveAgentProviderHint,
  type AgentAuthStatus,
  type ReadAgentAuthStatusOptions,
  type RunAgentSignOutOptions,
} from "../../runtime/agents/agent-auth.js";
import {
  agentCanSignOut,
  findCatalogAgent,
  findProgram,
  type CatalogAgent,
} from "../../runtime/agents/agent-catalog.js";
import { ccSwitchAppOf, type CcSwitchStore } from "../../runtime/agents/cc-switch.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { SubscriptionUsage, UsageAgent } from "../../runtime/agents/subscription-usage.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { CustomAgentRecord, StateDb } from "../../storage/state-db.js";
import { invalid, toMeshError } from "./schemas.js";

export interface AgentAuthControllerOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  catalog: readonly CatalogAgent[];
  agentConfig?: AgentConfigEngine;
  ccSwitch?: CcSwitchStore;
  authStatusReader?: (options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>;
  signOutRunner?: (options: RunAgentSignOutOptions) => Promise<{ message: string | null }>;
  requireKnown: (agentId: string) => void;
  customAgent: (agentId: string) => CustomAgentRecord | null;
  invalidateUsage: (agentId: string) => void;
  getFreshCachedUsage: (agentId: string) => SubscriptionUsage | undefined;
  fetchUsageDetached: (agentId: string, agent: UsageAgent) => Promise<SubscriptionUsage>;
}

/**
 * Handles agent authentication flows (`sign_in`, `cancel_sign_in`, read-only `auth_status`, `sign_out`).
 */
export class AgentAuthController {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly catalog: readonly CatalogAgent[];
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly authStatusReader: (options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>;
  private readonly signOutRunner: (options: RunAgentSignOutOptions) => Promise<{ message: string | null }>;
  private readonly requireKnown: (agentId: string) => void;
  private readonly customAgent: (agentId: string) => CustomAgentRecord | null;
  private readonly invalidateUsage: (agentId: string) => void;
  private readonly getFreshCachedUsage: (agentId: string) => SubscriptionUsage | undefined;
  private readonly fetchUsageDetached: (agentId: string, agent: UsageAgent) => Promise<SubscriptionUsage>;
  private readonly signingIn = new Map<string, AbortController>();

  constructor(options: AgentAuthControllerOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.catalog = options.catalog;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.authStatusReader = options.authStatusReader ?? readAgentAuthStatus;
    this.signOutRunner = options.signOutRunner ?? runAgentSignOut;
    this.requireKnown = options.requireKnown;
    this.customAgent = options.customAgent;
    this.invalidateUsage = options.invalidateUsage;
    this.getFreshCachedUsage = options.getFreshCachedUsage;
    this.fetchUsageDetached = options.fetchUsageDetached;
  }

  async signIn(
    agentId: string,
    methodId: string | undefined,
    input: Record<string, string> | undefined,
    signal: AbortSignal,
  ) {
    this.requireKnown(agentId);
    const catalogAgent = findCatalogAgent(this.catalog, agentId);
    const wantsProgram = methodId === "aa:program" || (methodId === undefined && catalogAgent?.login !== undefined);
    try {
      if (wantsProgram) {
        if (!catalogAgent?.login) throw invalid(`${agentId} has no sign-in command`, "no_login_command");
        const scan = await this.hub.scan(false);
        const program =
          this.stateDb.getAgentConfig(agentId)?.command ??
          scan.find((e) => e.agent_id === agentId)?.program ??
          findProgram(catalogAgent.programs, {
            folders: [...(catalogAgent.folders ?? []), ...managedToolsCatalogFolders()],
          }) ??
          catalogAgent.programs[0] ??
          agentId;
        const resolved = resolveSpawnCommand(program, [...catalogAgent.login]);
        if (!resolved.windowsVerbatimArguments) {
          return { status: "terminal" as const, terminal: { command: resolved.file, args: resolved.args } };
        }
        return { status: "terminal" as const, terminal: { command: program, args: [...catalogAgent.login] } };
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
          ? { status: "authenticated" as const, ...(result.account_label ? { account_label: result.account_label } : {}) }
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
        if (this.signingIn.get(agentId) === controller) {
          this.signingIn.delete(agentId);
        }
      }
    } catch (err) {
      throw toMeshError(err);
    }
  }

  cancelSignIn(agentId: string) {
    this.requireKnown(agentId);
    const controller = this.signingIn.get(agentId);
    if (!controller) {
      return { agent_id: agentId, cancelled: false };
    }
    this.signingIn.delete(agentId);
    controller.abort();
    return { agent_id: agentId, cancelled: true };
  }

  async authStatus(agentId: string, signal: AbortSignal) {
    this.requireKnown(agentId);
    const catalogAgent = findCatalogAgent(this.catalog, agentId);
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanEntry = scan.find((e) => e.agent_id === agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    const custom = this.customAgent(agentId);
    const program = config?.command ?? custom?.command ?? scanEntry?.program ?? null;
    const env = custom?.env ?? config?.env ?? undefined;
    const installed = Boolean(scanEntry?.installed || config?.command);
    const cachedUsage = this.getFreshCachedUsage(agentId);
    let activeProvider: ActiveAgentProviderHint | null = null;
    if (this.agentConfig) {
      const hint = this.agentConfig.authHintForAgent(agentId);
      if (hint?.active) {
        activeProvider = { name: hint.label ?? "Model Profile", hasKey: true, official: false };
      }
    } else {
      const ccApp = ccSwitchAppOf(agentId);
      if (ccApp && this.ccSwitch) {
        try {
          const listed = this.ccSwitch.list(ccApp);
          const cur = listed.providers.find((p) => p.current);
          if (cur) {
            activeProvider = { name: cur.name, hasKey: cur.hasKey, official: cur.official };
          }
        } catch {
          activeProvider = null;
        }
      }
    }
    try {
      return await this.authStatusReader({
        agentId,
        catalogAgent,
        installed,
        program,
        env,
        activeProvider,
        runtimeDescriptor: this.hub.lastDescriptor(agentId),
        cachedUsage,
        ...(agentId === "antigravity"
          ? { readUsage: () => this.fetchUsageDetached("antigravity", "antigravity") }
          : {}),
        signal,
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async signOut(agentId: string, signal: AbortSignal) {
    this.requireKnown(agentId);
    const catalogAgent = findCatalogAgent(this.catalog, agentId);
    if (!agentCanSignOut(this.catalog, agentId)) {
      throw new MeshCallError("failed_precondition", `${agentId} does not support sign-out`, {
        retryable: false,
        details: { reason: "sign_out_unsupported", agent_id: agentId },
      });
    }
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanEntry = scan.find((e) => e.agent_id === agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    const program = config?.command ?? scanEntry?.program ?? null;
    const env = config?.env ?? undefined;
    try {
      const result = await this.signOutRunner({
        agentId,
        catalogAgent,
        program,
        env,
        acpLogout:
          agentId === "antigravity"
            ? async (logoutSignal) => {
                await this.hub.ensureStarted(agentId);
                await this.hub.authenticate(
                  { agent: agentId, method_id: "logout" },
                  { ...(logoutSignal ? { signal: logoutSignal } : {}) },
                );
              }
            : undefined,
        signal,
      });
      this.stateDb.deleteLastSessionConfig(agentId);
      this.invalidateUsage(agentId);
      this.cacheDb.invalidateAgentCaps(agentId);
      let restarted = false;
      if (this.hub.runtimeInfo(agentId).status === "running") {
        await this.hub.restartAgent(agentId).catch(() => undefined);
        restarted = true;
      }
      this.hub.notifyAgentChanged(agentId);
      return {
        agent_id: agentId,
        signed_out: true,
        restarted,
        message: result.message,
      };
    } catch (err) {
      const reason =
        err && typeof err === "object" && "reason" in err && typeof (err as { reason?: unknown }).reason === "string"
          ? (err as { reason: string }).reason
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
}
