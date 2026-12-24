import { inheritedEnv } from "../../common/child-env.js";
import {
  applyAgentProxyEnv,
  createProxyFetch,
  detectSystemProxy,
  type ProxyConfig,
} from "../../common/network-proxy.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import {
  readSubscriptionUsage,
  usageAgentOf,
  type SubscriptionUsage,
  type UsageAgent,
} from "../../runtime/agents/subscription-usage.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { StateDb } from "../../storage/state-db.js";
import { awaitWithSignal } from "./schemas.js";

export const USAGE_TTL_MS = 10 * 60_000;
export const USAGE_NON_OK_TTL_MS = 60_000;

export interface AgentUsageControllerOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  effectiveProxyOf: (agentId: string) => ProxyConfig;
  usageReader?: (agent: UsageAgent) => Promise<SubscriptionUsage>;
  now: () => number;
}

/**
 * Manages SWR-cached, generation-deduplicated subscription usage queries for Claude, Codex, and Antigravity.
 * Fetches run detached from caller abort signals so closing a UI menu never aborts cache population.
 */
export class AgentUsageController {
  private readonly cacheDb: CacheDb;
  private readonly usageReader: (agent: UsageAgent) => Promise<SubscriptionUsage>;
  private readonly now: () => number;
  private readonly inflightUsage = new Map<UsageAgent, { generation: number; promise: Promise<SubscriptionUsage> }>();
  private readonly usageGeneration = new Map<string, number>();

  constructor(options: AgentUsageControllerOptions) {
    this.cacheDb = options.cacheDb;
    this.now = options.now;
    this.usageReader =
      options.usageReader ??
      (async (agent) => {
        const agentId = agent === "antigravity" ? "antigravity" : agent;
        const agentProxy = options.effectiveProxyOf(agentId);
        if (agent === "antigravity") {
          const cfg = options.stateDb.getAgentConfig("antigravity");
          const agyCommand =
            cfg?.command ??
            options.hub.lastScanEntries().find((entry) => entry.agent_id === "antigravity")?.program ??
            undefined;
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
          const env = applyAgentProxyEnv(inheritedEnv(), agentProxy, systemProxy, cfg?.env ?? undefined);
          return readSubscriptionUsage(agent, { ...(agyCommand ? { agyCommand } : {}), env });
        }
        const proxyFetch = createProxyFetch(() => options.effectiveProxyOf(agentId));
        if (agent === "claude") {
          const claudeDir = options.stateDb.getAgentConfig("claude")?.env?.CLAUDE_CONFIG_DIR?.trim();
          return readSubscriptionUsage(agent, { ...(claudeDir ? { claudeDir } : {}), fetch: proxyFetch });
        }
        const codexHome = options.stateDb.getAgentConfig("codex")?.env?.CODEX_HOME?.trim();
        return readSubscriptionUsage(agent, { ...(codexHome ? { codexHome } : {}), fetch: proxyFetch });
      });
  }

  invalidate(agentId: string): void {
    this.usageGeneration.set(agentId, (this.usageGeneration.get(agentId) ?? 0) + 1);
    const agent = usageAgentOf(agentId);
    if (agent) this.inflightUsage.delete(agent);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  getFreshCachedUsage(agentId: string): SubscriptionUsage | undefined {
    const cachedUsageRow = this.cacheDb.getSubscriptionUsage<SubscriptionUsage>(agentId);
    if (!cachedUsageRow) return undefined;
    const cachedUsageTtl = cachedUsageRow.data.status === "ok" ? USAGE_TTL_MS : USAGE_NON_OK_TTL_MS;
    return this.now() - Date.parse(cachedUsageRow.updatedAt) < cachedUsageTtl
      ? cachedUsageRow.data
      : undefined;
  }

  fetchDetached(agentId: string, agent: UsageAgent): Promise<SubscriptionUsage> {
    const gen = this.usageGeneration.get(agentId) ?? 0;
    const existing = this.inflightUsage.get(agent);
    if (existing && existing.generation === gen) {
      return existing.promise;
    }
    const promise = Promise.resolve()
      .then(() => this.usageReader(agent))
      .catch(
        (err): SubscriptionUsage => ({
          agent,
          status: "error",
          windows: [],
          error: err instanceof Error ? err.message : String(err),
          queriedAt: this.now(),
        }),
      )
      .then((usage) => {
        if (usage.status !== "error" && (this.usageGeneration.get(agentId) ?? 0) === gen) {
          try {
            this.cacheDb.setSubscriptionUsage(agentId, usage, null, new Date(this.now()).toISOString());
          } catch {
            // Best-effort cache write (e.g. ignore if cacheDb was closed during connector shutdown).
          }
        }
        return usage;
      })
      .finally(() => {
        const cur = this.inflightUsage.get(agent);
        if (cur?.promise === promise) this.inflightUsage.delete(agent);
      });
    this.inflightUsage.set(agent, { generation: gen, promise });
    return promise;
  }

  async queryUsage(agentId: string, refresh: boolean | undefined, signal?: AbortSignal) {
    const agent = usageAgentOf(agentId);
    if (!agent) return { agent_id: agentId, supported: false, cached: false, usage: null };
    const shape = (u: SubscriptionUsage) => ({
      status: u.status,
      plan: u.plan ?? null,
      windows: u.windows.map((w) => ({ name: w.name, used_percent: w.usedPercent, resets_at: w.resetsAt ?? null })),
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
          // Stale-while-revalidate: serve the latest device-cached snapshot immediately and refresh in the background.
          void this.fetchDetached(agentId, agent);
        }
        return { agent_id: agentId, supported: true, cached: true, usage: shape(cached.data) };
      }
    }
    const usage = await awaitWithSignal(this.fetchDetached(agentId, agent), signal);
    return { agent_id: agentId, supported: true, cached: false, usage: shape(usage) };
  }
}
