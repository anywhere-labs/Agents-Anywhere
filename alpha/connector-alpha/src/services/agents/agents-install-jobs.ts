/**
 * `AgentsInstallJobsController`: detached install/update job queue, throttled `Agents/watch`
 * notifications, upstream update checking, and one-click updater consuming declarative plugin
 * manifests (`installMethods`, `npmPackageSpec`) and `PluginRuntimeBridge` (`checkAgentUpdate`,
 * `prepareAgentUpdate`).
 *
 * ZERO hardcoded Agent IDs — all agent-specific pre-update commands, settle delays, and
 * fallback node package managers are declared by the target plugin's `ops.beforeUpdate`.
 */

import path from "node:path";

import { MeshCallError } from "meshcall";

import { inheritedEnv } from "../../common/child-env.js";
import {
  applyAgentProxyEnv,
  createProxyFetch,
  detectSystemProxy,
  type DetectedSystemProxy,
} from "../../common/network-proxy.js";
import type { PluginRuntimeBridge } from "../../plugin-host/bridge.js";
import type { AgentPluginManifest } from "../../plugin-sdk/index.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { StateDb } from "../../storage/state-db.js";
import {
  clearBadExecutableCache,
  probeAgentVersion,
  verifyInstalledAgentBinary,
  type AgentInstallMethod,
  type AgentPlatform,
  type AgentScanEntry,
  type CatalogAgent,
} from "../../runtime/agents/agent-catalog.js";
import {
  AGENT_UPDATE_CACHE_TTL_MS,
  buildAgentUpdateSourceFingerprint,
  buildExternalNodeManagerUpgradeCommand,
  classifyPostUpdateOutcome,
  externalManagerBinDirs,
  findExternalNodeManager,
  isWindowsFileLockOutput,
  prepareInstallCommandForPlatform,
  prependPathDirsEnv,
  resolveInstallOrigin,
  runAgentUpdatePlan,
  shellQuote,
  type AgentUpdateInfo,
  type AgentUpdatePlan,
  type CheckAgentUpdateOptions,
} from "../../runtime/agents/agent-updater.js";
import {
  parseCatalogNpmCommand,
  runManagedNpmInstall,
  type ManagedNpmInstallResult,
  type RunManagedNpmInstallOptions,
} from "../../runtime/agents/managed-npm.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import {
  classifyAgentInstallErrorCode,
  classifyRuntimeErrorCode,
  type TelemetrySink,
} from "../../runtime/telemetry/telemetry-reporter.js";
import type { AgentServiceHubAccessor } from "./hub-accessor.js";
import {
  INSTALL_OUTPUT_THROTTLE_MS,
  INSTALL_TIMEOUT_MS,
  KEPT_OUTPUT,
  awaitWithSignal,
  defaultInstallRunner,
  invalid,
  type AgentInstallJobInfo,
  type InstallRunResult,
  type InstallRunner,
} from "./schemas.js";

export interface AgentsInstallJobsOptions {
  readonly hub: MultiAgentAapHub;
  readonly hubAccess: AgentServiceHubAccessor;
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly getBridge: () => PluginRuntimeBridge;
  readonly explicitCatalog?: readonly CatalogAgent[];
  readonly installRunner?: InstallRunner;
  readonly managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  readonly updateChecker?: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  readonly detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  readonly platform: AgentPlatform;
  readonly env?: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly windowsUpdateSettleMs: number;
  readonly windowsUpdateRetryDelayMs: number;
  readonly telemetry?: TelemetrySink;
}

function envToRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

type ExternalNodeManager = Parameters<typeof findExternalNodeManager>[0];

function detectExternalManagerFromOutput(
  output: string,
  allowedManagers: readonly ("npm" | "pnpm" | "bun" | "yarn")[],
): ExternalNodeManager | null {
  if (!output || allowedManagers.length === 0) return null;
  const allow = new Set(allowedManagers);
  if (allow.has("pnpm") && /\bpnpm\b/iu.test(output)) return "pnpm";
  if (allow.has("bun") && /\bbun\b/iu.test(output)) return "bun";
  if (allow.has("npm") && /\bnpm\b/iu.test(output)) return "npm";
  return null;
}

export class AgentsInstallJobsController {
  private readonly hub: MultiAgentAapHub;
  private readonly hubAccess: AgentServiceHubAccessor;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly getBridge: () => PluginRuntimeBridge;
  private readonly explicitCatalog: readonly CatalogAgent[] | undefined;
  private readonly installRunner: InstallRunner;
  private readonly hasCustomInstallRunner: boolean;
  private readonly managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  private readonly customUpdateChecker?: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  private readonly detectSystemProxyFn: () => Promise<DetectedSystemProxy>;
  private readonly platform: AgentPlatform;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly now: () => number;
  private readonly windowsUpdateSettleMs: number;
  private readonly windowsUpdateRetryDelayMs: number;
  private readonly telemetry?: TelemetrySink;

  private readonly installing = new Set<string>();
  readonly installJobs = new Map<string, AgentInstallJobInfo>();
  private readonly installJobNotifyTimers = new Map<string, NodeJS.Timeout>();
  private readonly inflightUpdates = new Map<string, { generation: number; promise: Promise<AgentUpdateInfo> }>();
  private readonly latestUpdateFingerprint = new Map<string, string>();
  private readonly updateGeneration = new Map<string, number>();

  constructor(options: AgentsInstallJobsOptions) {
    this.hub = options.hub;
    this.hubAccess = options.hubAccess;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.getBridge = options.getBridge;
    this.explicitCatalog = options.explicitCatalog;
    this.installRunner = options.installRunner ?? defaultInstallRunner;
    this.hasCustomInstallRunner = options.installRunner !== undefined;
    if (options.managedNpmRunner) this.managedNpmRunner = options.managedNpmRunner;
    if (options.updateChecker) this.customUpdateChecker = options.updateChecker;
    this.detectSystemProxyFn = options.detectSystemProxy ?? (() => detectSystemProxy());
    this.platform = options.platform;
    this.env = options.env;
    this.now = options.now;
    this.windowsUpdateSettleMs = options.windowsUpdateSettleMs;
    this.windowsUpdateRetryDelayMs = options.windowsUpdateRetryDelayMs;
    if (options.telemetry) this.telemetry = options.telemetry;
  }

  getInstallJob(agentId: string, installed: boolean): AgentInstallJobInfo | undefined {
    const raw = this.installJobs.get(agentId);
    if (!raw) return undefined;
    return installed && raw.state === "failed" ? undefined : raw;
  }

  invalidateAgentUpdate(agentId: string): void {
    this.updateGeneration.set(agentId, (this.updateGeneration.get(agentId) ?? 0) + 1);
    this.latestUpdateFingerprint.delete(agentId);
    const prefix = `${agentId}\0`;
    for (const key of [...this.inflightUpdates.keys()]) {
      if (key.startsWith(prefix)) this.inflightUpdates.delete(key);
    }
    this.cacheDb.invalidateAgentUpdates(agentId);
  }

  private async buildServiceProxyEnv(): Promise<NodeJS.ProcessEnv> {
    const serviceProxy = this.stateDb.getSettings().serviceProxy;
    const systemProxy: DetectedSystemProxy =
      serviceProxy.mode === "system"
        ? await this.detectSystemProxyFn().catch(() => ({
            httpUrl: null,
            httpsUrl: null,
            socksUrl: null,
            noProxy: null,
            source: "none" as const,
          }))
        : { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" };
    return applyAgentProxyEnv(inheritedEnv(this.env), serviceProxy, systemProxy);
  }

  private flushInstallJobNotify(agentId: string): void {
    const existing = this.installJobNotifyTimers.get(agentId);
    if (existing) {
      clearTimeout(existing);
      this.installJobNotifyTimers.delete(agentId);
    }
    this.hub.notifyAgentChanged(agentId);
  }

  private updateInstallJob(
    agentId: string,
    patch: Partial<AgentInstallJobInfo>,
    options: { immediate?: boolean } = {},
  ): void {
    const prev = this.installJobs.get(agentId);
    if (!prev) return;
    const next: AgentInstallJobInfo = {
      ...prev,
      ...patch,
      ...(patch.output !== undefined ? { output: patch.output.slice(-KEPT_OUTPUT) } : {}),
    };
    const stageChanged = next.stage !== prev.stage || next.state !== prev.state || next.detail !== prev.detail;
    this.installJobs.set(agentId, next);
    if (options.immediate || stageChanged) {
      this.flushInstallJobNotify(agentId);
      return;
    }
    if (!this.installJobNotifyTimers.has(agentId)) {
      const timer = setTimeout(() => {
        this.installJobNotifyTimers.delete(agentId);
        this.hub.notifyAgentChanged(agentId);
      }, INSTALL_OUTPUT_THROTTLE_MS);
      timer.unref?.();
      this.installJobNotifyTimers.set(agentId, timer);
    }
  }

  private manifestInstallMethods(manifest: AgentPluginManifest): readonly AgentInstallMethod[] {
    return (manifest.installMethods ?? []).filter((m) => m.platforms.includes(this.platform));
  }

  private checkOneAgentUpdateDetached(
    agentId: string,
    scanEntry: AgentScanEntry | undefined,
    fingerprint: string,
  ): Promise<AgentUpdateInfo> {
    const gen = this.updateGeneration.get(agentId) ?? 0;
    const inflightKey = `${agentId}\0${fingerprint}`;
    this.latestUpdateFingerprint.set(agentId, fingerprint);
    const existing = this.inflightUpdates.get(inflightKey);
    if (existing && existing.generation === gen) {
      return existing.promise;
    }
    const manifest = this.hubAccess.manifestOf(agentId);
    const promise = Promise.resolve()
      .then(async (): Promise<AgentUpdateInfo> => {
        const proxyEnv = await this.buildServiceProxyEnv();
        const program = this.stateDb.getAgentConfig(agentId)?.command ?? scanEntry?.program ?? null;
        let installedVersion = scanEntry?.version ?? null;
        if (!installedVersion && scanEntry?.installed && program) {
          installedVersion = await probeAgentVersion(program, proxyEnv).catch(() => null);
        }
        if (this.customUpdateChecker) {
          const syntheticAgent = this.explicitCatalog?.find((c) => c.id === agentId) ?? null;
          return this.customUpdateChecker({
            agent: syntheticAgent,
            agentId,
            installedVersion,
            program,
            availableMethods: scanEntry?.install_methods ?? [],
            ...(scanEntry?.external_npm_available !== undefined
              ? { externalNpmAvailable: scanEntry.external_npm_available }
              : {}),
            platform: this.platform,
            ...(Object.keys(proxyEnv).length > 0 ? { env: proxyEnv } : {}),
            now: this.now,
          });
        }
        if (!manifest) {
          return {
            agent_id: agentId,
            supported: false,
            status: "unsupported",
            current_version: installedVersion,
            latest_version: null,
            update_available: false,
            can_update: false,
            update_method: null,
            update_command: null,
            checked_at: null,
            cached: false,
            error: null,
          };
        }
        const bridge = this.getBridge();
        await bridge.ready;
        const res = await bridge.checkAgentUpdate(agentId, {
          platform: this.platform,
          env: envToRecord(proxyEnv),
          program,
          currentVersion: installedVersion,
          availableMethods: (scanEntry?.install_methods ?? []).map((m) => ({
            id: m.id,
            command: m.command,
            available: m.available,
          })),
          ...(scanEntry?.external_npm_available !== undefined
            ? { externalNpmAvailable: scanEntry.external_npm_available }
            : {}),
          settings: this.hubAccess.effectivePluginSettings(agentId),
        });
        return {
          agent_id: agentId,
          supported: res.supported === true,
          status: res.status ?? (res.updateAvailable ? "update_available" : "up_to_date"),
          current_version: res.currentVersion ?? installedVersion,
          latest_version: res.latestVersion ?? null,
          update_available: res.updateAvailable,
          can_update: res.canUpdate ?? false,
          update_method: res.updateMethod ?? null,
          update_command: res.updateCommand ?? null,
          ...(res.updateManagedBy ? { update_managed_by: res.updateManagedBy } : {}),
          checked_at: res.checkedAt ?? new Date(this.now()).toISOString(),
          cached: false,
          error: res.detail ?? null,
        };
      })
      .catch(
        (err): AgentUpdateInfo => ({
          agent_id: agentId,
          supported: Boolean(manifest),
          status: "error",
          current_version: scanEntry?.version ?? null,
          latest_version: null,
          update_available: false,
          can_update: false,
          update_method: null,
          update_command: null,
          checked_at: new Date(this.now()).toISOString(),
          cached: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      .then((info) => {
        if (
          info.status !== "error" &&
          (this.updateGeneration.get(agentId) ?? 0) === gen &&
          this.latestUpdateFingerprint.get(agentId) === fingerprint
        ) {
          try {
            this.cacheDb.setAgentUpdate(
              agentId,
              info,
              fingerprint,
              info.checked_at ?? new Date(this.now()).toISOString(),
            );
          } catch {
            // Best-effort cache write.
          }
        }
        return info;
      })
      .finally(() => {
        const cur = this.inflightUpdates.get(inflightKey);
        if (cur?.promise === promise) this.inflightUpdates.delete(inflightKey);
      });
    this.inflightUpdates.set(inflightKey, { generation: gen, promise });
    return promise;
  }

  async install(
    agentId: string,
    method: AgentInstallMethod["id"] | undefined,
    signal: AbortSignal,
  ) {
    const manifest = this.hubAccess.manifestOf(agentId);
    if (!manifest) throw invalid(`${agentId} is not an agent with an installer`, "no_installer");
    const methods = this.manifestInstallMethods(manifest);
    const chosen = method ? methods.find((m) => m.id === method) : methods[0];
    if (!chosen) {
      throw invalid(`${manifest.name} has no ${method ?? "install"} method for ${this.platform}`, "no_install_method");
    }
    if (this.installing.has(agentId)) {
      throw new MeshCallError("failed_precondition", `${manifest.name} is already being installed`, {
        retryable: false,
        details: { reason: "install_in_progress" },
      });
    }
    this.installing.add(agentId);
    const startedAt = new Date(this.now()).toISOString();
    this.installJobs.set(agentId, {
      method: chosen.id,
      state: "running",
      stage: "preparing",
      progress: 5,
      detail: null,
      started_at: startedAt,
      ended_at: null,
      exit_code: null,
      error: null,
      output: "",
    });
    this.flushInstallJobNotify(agentId);

    const jobPromise = this.hub.withAgentWrite(agentId, async () => {
      try {
        const env = await this.buildServiceProxyEnv();
        const parsedNpm = chosen.id === "npm" ? parseCatalogNpmCommand(chosen.command) : null;
        const useManagedNpm = Boolean(
          parsedNpm && (this.managedNpmRunner !== undefined || !this.hasCustomInstallRunner),
        );
        let result: InstallRunResult;
        if (useManagedNpm && parsedNpm) {
          result = await (this.managedNpmRunner ?? runManagedNpmInstall)({
            packageSpec: parsedNpm.packageSpec,
            extraFlags: parsedNpm.extraFlags,
            env,
            fetchImpl: createProxyFetch(() => this.stateDb.getSettings().serviceProxy),
            timeoutMs: INSTALL_TIMEOUT_MS,
            platform: this.platform === "windows" ? "win32" : this.platform === "macos" ? "darwin" : "linux",
            onProgress: (ev) => {
              this.updateInstallJob(agentId, {
                stage: ev.stage,
                progress: ev.progress,
                ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
                ...(ev.output !== undefined ? { output: ev.output } : {}),
              });
            },
          });
        } else {
          this.updateInstallJob(agentId, { stage: "installing", progress: null }, { immediate: true });
          result = await this.installRunner(prepareInstallCommandForPlatform(chosen.command, chosen.id, this.platform), {
            timeoutMs: INSTALL_TIMEOUT_MS,
            env,
            onOutput: (outputTail) => {
              this.updateInstallJob(agentId, { output: outputTail });
            },
          });
        }
        this.updateInstallJob(agentId, { stage: "verifying", progress: 92, output: result.output }, { immediate: true });
        clearBadExecutableCache();
        this.invalidateAgentUpdate(agentId);
        const scan = await this.hub.scan(true);
        const postEntry = scan.find((e) => e.agent_id === agentId);
        const installed = postEntry?.installed ?? false;
        let succeeded = result.exitCode === 0 && result.error === undefined;
        let errorMsg = result.error ?? null;
        if (succeeded && !installed) {
          succeeded = false;
          errorMsg = "Agent executable was not found after installation.";
        }
        if (succeeded && postEntry?.program) {
          const nodePlat: NodeJS.Platform =
            this.platform === "windows" ? "win32" : this.platform === "macos" ? "darwin" : "linux";
          const check = await verifyInstalledAgentBinary(postEntry.program, { env, platform: nodePlat });
          if (!check.ok) {
            succeeded = false;
            errorMsg = `Installed executable appears corrupted or incomplete (${check.reason}). Clear your package manager cache and reinstall.`;
          }
        }
        await this.hub.finishAgentOperation(agentId, "install", succeeded);
        this.cacheDb.invalidateAgentCaps(agentId);
        const endedAt = new Date(this.now()).toISOString();
        const trimmedOutput = result.output.slice(-KEPT_OUTPUT);
        this.updateInstallJob(
          agentId,
          {
            state: succeeded ? "succeeded" : "failed",
            stage: succeeded ? "succeeded" : "failed",
            progress: succeeded ? 100 : (this.installJobs.get(agentId)?.progress ?? null),
            ended_at: endedAt,
            exit_code: result.exitCode,
            error: errorMsg,
            output: trimmedOutput,
          },
          { immediate: true },
        );
        this.telemetry?.recordAgentLifecycle({
          agentId,
          op: "install",
          outcome: succeeded ? "ok" : "error",
          ...(succeeded ? {} : { errorCode: classifyAgentInstallErrorCode(errorMsg, trimmedOutput) }),
        });
        return {
          agent_id: agentId,
          method: chosen.id,
          state: succeeded ? ("succeeded" as const) : ("failed" as const),
          exit_code: result.exitCode,
          error: errorMsg,
          output: trimmedOutput,
          installed,
        };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.telemetry?.recordAgentLifecycle({
          agentId,
          op: "install",
          outcome: "error",
          errorCode: classifyRuntimeErrorCode(err),
        });
        this.updateInstallJob(
          agentId,
          {
            state: "failed",
            stage: "failed",
            ended_at: new Date(this.now()).toISOString(),
            error: errorMsg,
          },
          { immediate: true },
        );
        throw err;
      } finally {
        this.installing.delete(agentId);
        const pendingTimer = this.installJobNotifyTimers.get(agentId);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          this.installJobNotifyTimers.delete(agentId);
        }
      }
    });

    jobPromise.catch(() => undefined);
    return awaitWithSignal(jobPromise, signal);
  }

  async checkUpdates(agentId: string | undefined, force: boolean | undefined, signal: AbortSignal) {
    const scan =
      force === true
        ? await this.hub.scan(true)
        : this.hub.lastScanEntries().length > 0
          ? this.hub.lastScanEntries()
          : await this.hub.scan(false);

    const targets = agentId
      ? [agentId]
      : scan
          .filter((entry) => entry.kind === "builtin" && entry.installed)
          .map((entry) => entry.agent_id);

    const scanById = new Map(scan.map((entry) => [entry.agent_id, entry]));
    const results: AgentUpdateInfo[] = new Array(targets.length);
    let cursor = 0;
    const concurrency = Math.min(5, Math.max(1, targets.length));

    const worker = async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= targets.length) break;
        const id = targets[idx]!;
        const entry = scanById.get(id);
        const program = this.stateDb.getAgentConfig(id)?.command ?? entry?.program ?? null;
        const origin = resolveInstallOrigin(id, program, this.platform).origin;
        const fp = buildAgentUpdateSourceFingerprint(entry?.version, program, this.platform, origin);
        if (!force) {
          const cached = this.cacheDb.getAgentUpdate<AgentUpdateInfo>(id);
          if (cached && cached.sourceFingerprint === fp && cached.data.status !== "error") {
            const ageMs = this.now() - Date.parse(cached.updatedAt);
            if (Number.isFinite(ageMs) && ageMs < AGENT_UPDATE_CACHE_TTL_MS) {
              results[idx] = { ...cached.data, cached: true };
              continue;
            }
          }
        }
        results[idx] = await awaitWithSignal(this.checkOneAgentUpdateDetached(id, entry, fp), signal);
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return { updates: results };
  }

  async update(agentId: string, signal: AbortSignal) {
    const manifest = this.hubAccess.manifestOf(agentId);
    if (!manifest) {
      throw invalid(`${agentId} does not support one-click updates`, "update_unsupported");
    }
    const preScan =
      this.hub.lastScanEntries().length > 0 ? this.hub.lastScanEntries() : await this.hub.scan(false);
    const entry = preScan.find((e) => e.agent_id === agentId);
    if (!entry?.installed) {
      throw new MeshCallError("failed_precondition", `${manifest.name} is not installed on this device`, {
        retryable: false,
        details: { reason: "agent_not_installed", agent_id: agentId },
      });
    }

    const program = this.stateDb.getAgentConfig(agentId)?.command ?? entry.program;
    const originInfo = resolveInstallOrigin(agentId, program, this.platform);
    const lookupEnv = inheritedEnv(this.env);
    const bridge = this.getBridge();
    await bridge.ready;
    const settings = this.hubAccess.effectivePluginSettings(agentId);

    const checkedPlan = await bridge.checkAgentUpdate(agentId, {
      platform: this.platform,
      env: envToRecord(lookupEnv),
      program,
      currentVersion: entry.version,
      availableMethods: entry.install_methods.map((m) => ({
        id: m.id,
        command: m.command,
        available: m.available,
      })),
      ...(entry.external_npm_available !== undefined
        ? { externalNpmAvailable: entry.external_npm_available }
        : {}),
      planOnly: true,
      settings,
      signal,
    });

    const plan: AgentUpdatePlan | null =
      checkedPlan.canUpdate && checkedPlan.updateMethod && checkedPlan.updateCommand
        ? {
            method: checkedPlan.updateMethod,
            command: checkedPlan.updateCommand,
            ...(checkedPlan.stagedBinary
              ? {
                  stagedBinary: {
                    targetPath: checkedPlan.stagedBinary.targetPath,
                    binaryName: checkedPlan.stagedBinary.binaryName,
                    buildCommand: (stagingDir: string) => {
                      const quotedStaging = shellQuote(stagingDir, this.platform);
                      if (checkedPlan.stagedBinary?.commandTemplate) {
                        const tokenQuoted = shellQuote("__AA_STAGING_DIR__", this.platform);
                        return checkedPlan.stagedBinary.commandTemplate.replace(tokenQuoted, quotedStaging);
                      }
                      return checkedPlan.updateCommand!.replace("<staging>", quotedStaging);
                    },
                  },
                }
              : {}),
            ...(checkedPlan.managedNpm
              ? {
                  managedNpm: {
                    packageSpec: checkedPlan.managedNpm.packageSpec,
                    extraFlags: [...checkedPlan.managedNpm.extraFlags],
                  },
                }
              : {}),
            ...(checkedPlan.managerPath ? { managerPath: checkedPlan.managerPath } : {}),
            ...(checkedPlan.managerBinDir ? { managerBinDir: checkedPlan.managerBinDir } : {}),
          }
        : null;

    if (!plan) {
      const managedApp =
        checkedPlan.updateManagedBy ??
        (originInfo.origin === "app_bundle" ? originInfo.embeddedCodexApp : null);
      const managedAppLabel =
        managedApp === "chatgpt_app" ? "ChatGPT" : managedApp === "codex_app" ? "Codex" : null;
      throw new MeshCallError(
        "failed_precondition",
        managedAppLabel
          ? `${manifest.name} is managed by ${managedAppLabel}; update it in ${managedAppLabel} instead`
          : `${manifest.name} does not have an available updater on this device`,
        {
          retryable: false,
          details: {
            reason: "update_unsupported",
            agent_id: agentId,
            ...(managedApp ? { update_managed_by: managedApp } : {}),
          },
        },
      );
    }

    if (this.installing.has(agentId)) {
      throw new MeshCallError(
        "failed_precondition",
        `${manifest.name} is already being installed or updated`,
        { retryable: false, details: { reason: "install_in_progress", agent_id: agentId } },
      );
    }

    const execute = async () => {
      const previousVersion = entry.version;
      const currentFingerprint = buildAgentUpdateSourceFingerprint(
        entry.version,
        program,
        this.platform,
        originInfo.origin,
      );
      const cachedUpdate = this.cacheDb.getAgentUpdate<AgentUpdateInfo>(agentId);
      const cachedAgeMs = cachedUpdate ? this.now() - Date.parse(cachedUpdate.updatedAt) : Number.NaN;
      const knownLatestVersion =
        cachedUpdate &&
        cachedUpdate.sourceFingerprint === currentFingerprint &&
        cachedUpdate.data.supported &&
        cachedUpdate.data.status !== "error" &&
        Number.isFinite(cachedAgeMs) &&
        cachedAgeMs < AGENT_UPDATE_CACHE_TTL_MS
          ? cachedUpdate.data.latest_version
          : null;

      const prep = await bridge.prepareAgentUpdate(agentId, {
        platform: this.platform, env: envToRecord(lookupEnv), program, settings, execute: false, signal,
      });
      const wasRunning = this.hub.runtimeInfo(agentId).status === "running";
      const mustStop = Boolean(plan.stagedBinary || prep.stopRunning || prep.preCommands?.length || this.platform === "windows");
      const resume = mustStop ? await this.hub.pauseForUpdate(agentId) : undefined;
      const stoppedBeforeUpdate = Boolean(resume && wasRunning);
      let binaryCorrupted = false;
      let restored = false;
      const restore = async () => {
        if (restored) return;
        restored = true;
        resume?.();
        if (stoppedBeforeUpdate && !binaryCorrupted) await this.hub.ensureStarted(agentId);
      };
      const sleepBrief = async (ms: number): Promise<void> => {
        if (ms <= 0 || signal.aborted) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
      };

      const runPluginPreCommands = async (env: NodeJS.ProcessEnv): Promise<void> => {
        if (signal.aborted || !prep.preCommands?.length) return;
        for (const cmd of prep.preCommands) {
          if (signal.aborted) return;
          try {
            await this.installRunner(cmd, { timeoutMs: 5_000, signal, env });
          } catch {
            // Best-effort pre-update command (e.g. stopping older daemon builds).
          }
        }
      };

      try {
        const baseEnv = await this.buildServiceProxyEnv();
        const nodePlat: NodeJS.Platform =
          this.platform === "windows" ? "win32" : this.platform === "macos" ? "darwin" : "linux";
        const managerDirs = [
          ...(plan.managerBinDir ? [plan.managerBinDir] : []),
          ...externalManagerBinDirs(program, originInfo.resolvedProgram, this.platform),
        ];
        const env = managerDirs.length > 0 ? prependPathDirsEnv(baseEnv, managerDirs, nodePlat) : baseEnv;

        if (prep.preCommands?.length) {
          await runPluginPreCommands(env);
        }
        if (this.platform === "windows" && (stoppedBeforeUpdate || (prep.preCommands?.length ?? 0) > 0)) {
          await sleepBrief(this.windowsUpdateSettleMs);
        }

        let effectiveMethod = plan.method;
        const executeUpdatePlan = async (): Promise<InstallRunResult> => {
          if (plan.managedNpm && (this.managedNpmRunner !== undefined || !this.hasCustomInstallRunner)) {
            return (this.managedNpmRunner ?? runManagedNpmInstall)({
              packageSpec: plan.managedNpm.packageSpec,
              extraFlags: plan.managedNpm.extraFlags,
              env,
              fetchImpl: createProxyFetch(() => this.stateDb.getSettings().serviceProxy),
              timeoutMs: INSTALL_TIMEOUT_MS,
              signal,
              platform: nodePlat,
            });
          }
          return runAgentUpdatePlan(plan, {
            runner: this.installRunner,
            timeoutMs: INSTALL_TIMEOUT_MS,
            signal,
            env,
            platform: this.platform,
          });
        };

        let result = await executeUpdatePlan();
        if (
          this.platform === "windows" &&
          !signal.aborted &&
          (result.exitCode !== 0 || result.error !== undefined) &&
          isWindowsFileLockOutput(result)
        ) {
          await runPluginPreCommands(env);
          await sleepBrief(this.windowsUpdateRetryDelayMs);
          result = await executeUpdatePlan();
        }

        // Generic plugin-declared package-manager fallback when native self-update fails
        // (uses `prep.fallbackManagers` and `manifest.npmPackageSpec` — zero hardcoded Agent IDs).
        if (
          plan.method === "native" &&
          (prep.fallbackManagers?.length ?? 0) > 0 &&
          manifest.npmPackageSpec &&
          !signal.aborted &&
          (result.exitCode !== 0 || result.error !== undefined)
        ) {
          const detectedManager = detectExternalManagerFromOutput(result.output, prep.fallbackManagers!);
          if (detectedManager) {
            const detectedManagerPath = findExternalNodeManager(detectedManager, {
              program,
              resolvedProgram: originInfo.resolvedProgram,
              platform: this.platform,
              env: baseEnv,
            });
            const detectedManagerBinDir = detectedManagerPath
              ? this.platform === "windows"
                ? path.win32.dirname(detectedManagerPath)
                : path.posix.dirname(detectedManagerPath)
              : undefined;
            const fallbackEnv = detectedManagerBinDir
              ? prependPathDirsEnv(env, [detectedManagerBinDir], nodePlat)
              : env;
            const pkgSpec = manifest.npmPackageSpec.includes("@latest")
              ? manifest.npmPackageSpec
              : `${manifest.npmPackageSpec}@latest`;
            const fallbackCmd = buildExternalNodeManagerUpgradeCommand(
              detectedManager,
              pkgSpec,
              this.platform,
              [],
              detectedManagerPath,
            );
            effectiveMethod = "npm";
            result = await this.installRunner(fallbackCmd, {
              timeoutMs: INSTALL_TIMEOUT_MS,
              signal,
              env: fallbackEnv,
            });
          }
        }

        const commandSucceeded = result.exitCode === 0 && result.error === undefined;
        clearBadExecutableCache();
        this.cacheDb.invalidateAgentsScan();
        this.cacheDb.invalidateAgentCaps(agentId);
        this.invalidateAgentUpdate(agentId);
        const postScan = await this.hub.scan(true);
        const postEntry = postScan.find((e) => e.agent_id === agentId);
        const postInstalled = postEntry?.installed === true;
        const postVersion = postEntry?.version ?? null;
        const postProgram = this.stateDb.getAgentConfig(agentId)?.command ?? postEntry?.program ?? program;

        let corruptedError: string | null = null;
        if (commandSucceeded && postInstalled && postProgram) {
          const check = await verifyInstalledAgentBinary(postProgram, { env, platform: nodePlat });
          if (!check.ok) {
            binaryCorrupted = true;
            corruptedError = `Updated executable appears corrupted or incomplete (${check.reason}). Clear your package manager cache and reinstall.`;
          }
        }

        const classified = classifyPostUpdateOutcome({
          agentId,
          agentName: manifest.name,
          commandSucceeded,
          commandError: result.error ?? null,
          installed: postInstalled,
          binaryCorrupted,
          corruptedError,
          previousVersion,
          postVersion,
          knownLatestVersion,
        });

        const updateOk = classified.state === "succeeded";
        if (!postInstalled) binaryCorrupted = true;
        const outcome = await this.hub.finishAgentOperation(agentId, "update", updateOk);
        let restarted = outcome.restarted;
        let restartError = outcome.restart_error ?? null;
        try {
          await restore();
          if (stoppedBeforeUpdate && !binaryCorrupted) restarted = this.hub.runtimeInfo(agentId).status === "running";
        } catch {
          restarted = false;
          restartError = "Failed to start updated agent";
        }
        this.hub.notifyAgentChanged(agentId);
        this.telemetry?.recordAgentLifecycle({
          agentId,
          op: "update",
          outcome: updateOk ? "ok" : "error",
          ...(updateOk ? {} : { errorCode: classifyAgentInstallErrorCode(classified.error, result.output) }),
        });

        return {
          agent_id: agentId,
          method: effectiveMethod,
          state: classified.state,
          outcome: classified.outcome,
          installed: postInstalled,
          exit_code: result.exitCode,
          error: classified.error,
          output: result.output.slice(-KEPT_OUTPUT),
          previous_version: previousVersion,
          version: postVersion,
          restarted,
          restart_error: restartError,
        };
      } finally {
        if (!restored) {
          await restore().catch(() => undefined);
          this.hub.notifyAgentChanged(agentId);
        }
      }
    };
    this.installing.add(agentId);
    try {
      return await this.hub.withAgentWrite(agentId, execute);
    } finally {
      this.installing.delete(agentId);
    }
  }
}
