import path from "node:path";

import { MeshCallError } from "meshcall";

import { inheritedEnv } from "../../common/child-env.js";
import {
  applyAgentProxyEnv,
  createProxyFetch,
  detectSystemProxy,
  type DetectedSystemProxy,
} from "../../common/network-proxy.js";
import {
  clearBadExecutableCache,
  findCatalogAgent,
  installMethods,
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
  buildCodexDaemonStopCommand,
  buildExternalNodeManagerUpgradeCommand,
  checkAgentUpdate,
  classifyPostUpdateOutcome,
  detectCodexExternalManagerFromOutput,
  externalManagerBinDirs,
  findExternalNodeManager,
  isWindowsFileLockOutput,
  prepareInstallCommandForPlatform,
  prependPathDirsEnv,
  resolveAgentUpdatePlan,
  resolveInstallOrigin,
  runAgentUpdatePlan,
  type AgentUpdateInfo,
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
import type { CacheDb } from "../../storage/cache-db.js";
import type { StateDb } from "../../storage/state-db.js";
import {
  defaultInstallRunner,
  INSTALL_OUTPUT_THROTTLE_MS,
  INSTALL_TIMEOUT_MS,
  KEPT_OUTPUT,
  type InstallRunner,
  type InstallRunResult,
} from "./install-runner.js";
import { awaitWithSignal, invalid, type AgentInstallJobInfo } from "./schemas.js";

export interface AgentInstallUpdateControllerOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  catalog: readonly CatalogAgent[];
  platform: AgentPlatform;
  env?: NodeJS.ProcessEnv;
  now: () => number;
  installRunner?: InstallRunner;
  managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  updateChecker?: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  windowsUpdateSettleMs?: number;
  windowsUpdateRetryDelayMs?: number;
  telemetry?: TelemetrySink;
  requireKnown: (agentId: string) => void;
}

/**
 * Manages detached one-click agent installations, 6h-cached update checks (with fingerprint-isolated
 * in-flight deduplication), and safe cross-platform updates (including Windows file-lock settle/retry).
 */
export class AgentInstallUpdateController {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly catalog: readonly CatalogAgent[];
  private readonly platform: AgentPlatform;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly now: () => number;
  private readonly installRunner: InstallRunner;
  private readonly hasCustomInstallRunner: boolean;
  private readonly managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  private readonly updateChecker: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  private readonly detectSystemProxyFn: () => Promise<DetectedSystemProxy>;
  private readonly windowsUpdateSettleMs: number;
  private readonly windowsUpdateRetryDelayMs: number;
  private readonly telemetry?: TelemetrySink;
  private readonly requireKnown: (agentId: string) => void;

  private readonly installing = new Set<string>();
  readonly installJobs = new Map<string, AgentInstallJobInfo>();
  private readonly installJobNotifyTimers = new Map<string, NodeJS.Timeout>();
  private readonly inflightUpdates = new Map<string, { generation: number; promise: Promise<AgentUpdateInfo> }>();
  private readonly latestUpdateFingerprint = new Map<string, string>();
  private readonly updateGeneration = new Map<string, number>();

  constructor(options: AgentInstallUpdateControllerOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.catalog = options.catalog;
    this.platform = options.platform;
    this.env = options.env;
    this.now = options.now;
    this.installRunner = options.installRunner ?? defaultInstallRunner;
    this.hasCustomInstallRunner = options.installRunner !== undefined;
    if (options.managedNpmRunner) this.managedNpmRunner = options.managedNpmRunner;
    this.detectSystemProxyFn = options.detectSystemProxy ?? (() => detectSystemProxy());
    this.updateChecker =
      options.updateChecker ??
      ((opts) =>
        checkAgentUpdate({
          ...opts,
          fetchImpl: opts.fetchImpl ?? createProxyFetch(() => this.stateDb.getSettings().serviceProxy),
        }));
    this.windowsUpdateSettleMs = options.windowsUpdateSettleMs ?? 400;
    this.windowsUpdateRetryDelayMs = options.windowsUpdateRetryDelayMs ?? 1200;
    this.telemetry = options.telemetry;
    this.requireKnown = options.requireKnown;
  }

  getVisibleInstallJob(agentId: string, installed: boolean): AgentInstallJobInfo | undefined {
    const rawInstallJob = this.installJobs.get(agentId);
    return rawInstallJob && !(installed && rawInstallJob.state === "failed") ? rawInstallJob : undefined;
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
    const catalogAgent = findCatalogAgent(this.catalog, agentId) ?? null;
    const promise = Promise.resolve()
      .then(async () => {
        const proxyEnv = await this.buildServiceProxyEnv();
        const program = this.stateDb.getAgentConfig(agentId)?.command ?? scanEntry?.program ?? null;
        let installedVersion = scanEntry?.version ?? null;
        if (!installedVersion && scanEntry?.installed && program) {
          installedVersion = await probeAgentVersion(program, proxyEnv).catch(() => null);
        }
        return this.updateChecker({
          agent: catalogAgent,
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
      })
      .catch(
        (err): AgentUpdateInfo => ({
          agent_id: agentId,
          supported: Boolean(catalogAgent),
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
            this.cacheDb.setAgentUpdate(agentId, info, fingerprint, info.checked_at ?? new Date(this.now()).toISOString());
          } catch {
            // Best-effort cache write (e.g. ignore if cacheDb was closed during shutdown).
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

  async install(agentId: string, method: AgentInstallMethod["id"] | undefined, signal: AbortSignal) {
    const catalogAgent = findCatalogAgent(this.catalog, agentId);
    if (!catalogAgent) throw invalid(`${agentId} is not an agent with an installer`, "no_installer");
    const methods = installMethods(catalogAgent, this.platform);
    const chosen = method ? methods.find((m) => m.id === method) : methods[0];
    if (!chosen) throw invalid(`${catalogAgent.name} has no ${method ?? "install"} method for ${this.platform}`, "no_install_method");
    if (this.installing.has(agentId)) {
      throw new MeshCallError("failed_precondition", `${catalogAgent.name} is already being installed`, {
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

    // Run detached from `signal` so closing the install dialog or refreshing the page never interrupts an in-flight install.
    const jobPromise = (async () => {
      try {
        const env = await this.buildServiceProxyEnv();
        const parsedNpm = chosen.id === "npm" ? parseCatalogNpmCommand(chosen.command) : null;
        const useManagedNpm = Boolean(parsedNpm && (this.managedNpmRunner !== undefined || !this.hasCustomInstallRunner));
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
        this.updateInstallJob(
          agentId,
          { stage: "verifying", progress: 92, output: result.output },
          { immediate: true },
        );
        clearBadExecutableCache();
        this.invalidateAgentUpdate(agentId);
        const scan = await this.hub.scan(true);
        const postEntry = scan.find((e) => e.agent_id === agentId);
        const installed = postEntry?.installed ?? false;
        let succeeded = result.exitCode === 0 && result.error === undefined;
        let errorMsg = result.error ?? null;
        if (succeeded && postEntry?.program) {
          const nodePlat: NodeJS.Platform =
            this.platform === "windows" ? "win32" : this.platform === "macos" ? "darwin" : "linux";
          const check = await verifyInstalledAgentBinary(postEntry.program, { env, platform: nodePlat });
          if (!check.ok) {
            succeeded = false;
            errorMsg = `Installed executable appears corrupted or incomplete (${check.reason}). Clear your package manager cache and reinstall.`;
          }
        }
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
    })();

    // Prevent unhandled rejections if the caller disconnects before the detached install throws.
    jobPromise.catch(() => undefined);
    return awaitWithSignal(jobPromise, signal);
  }

  async checkUpdates(agentId: string | undefined, force: boolean | undefined, signal: AbortSignal) {
    if (agentId) this.requireKnown(agentId);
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
        // Include the install origin so cached results survive neither an install-path change nor an
        // origin-classification change (e.g. a CLI later recognized as bundled in a desktop app).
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
    this.requireKnown(agentId);
    const catalogAgent = findCatalogAgent(this.catalog, agentId);
    if (!catalogAgent) {
      throw invalid(`${agentId} does not support one-click updates`, "update_unsupported");
    }
    const preScan =
      this.hub.lastScanEntries().length > 0 ? this.hub.lastScanEntries() : await this.hub.scan(false);
    const entry = preScan.find((e) => e.agent_id === agentId);
    if (!entry?.installed) {
      throw new MeshCallError("failed_precondition", `${catalogAgent.name} is not installed on this device`, {
        retryable: false,
        details: { reason: "agent_not_installed", agent_id: agentId },
      });
    }
    const program = this.stateDb.getAgentConfig(agentId)?.command ?? entry.program;
    const originInfo = resolveInstallOrigin(agentId, program, this.platform);
    const lookupEnv = inheritedEnv(this.env);
    const plan = resolveAgentUpdatePlan({
      agent: catalogAgent,
      program,
      platform: this.platform,
      availableMethods: entry.install_methods,
      env: lookupEnv,
      ...(entry.external_npm_available !== undefined ? { externalNpmAvailable: entry.external_npm_available } : {}),
    });
    if (!plan) {
      const managedApp = originInfo.origin === "app_bundle" ? originInfo.embeddedCodexApp : null;
      const managedAppLabel = managedApp === "chatgpt_app" ? "ChatGPT" : managedApp === "codex_app" ? "Codex" : null;
      throw new MeshCallError(
        "failed_precondition",
        managedAppLabel
          ? `${catalogAgent.name} is managed by ${managedAppLabel}; update it in ${managedAppLabel} instead`
          : `${catalogAgent.name} does not have an available updater on this device`,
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
      throw new MeshCallError("failed_precondition", `${catalogAgent.name} is already being installed or updated`, {
        retryable: false,
        details: { reason: "install_in_progress", agent_id: agentId },
      });
    }

    this.installing.add(agentId);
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
    const runtimeBefore = this.hub.runtimeInfo(agentId);
    const wasRunning =
      runtimeBefore.enabled && (runtimeBefore.status === "running" || runtimeBefore.status === "starting");
    const mustStopBeforeSwap = Boolean(plan.stagedBinary) || this.platform === "windows";
    const shouldDropBeforeSwap =
      mustStopBeforeSwap && (wasRunning || (this.platform === "windows" && runtimeBefore.status !== "disabled"));
    let stoppedBeforeUpdate = false;
    let restartAttempted = false;
    let binaryCorrupted = false;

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

    const stopCodexDaemonIfWindows = async (env: NodeJS.ProcessEnv): Promise<void> => {
      if (this.platform !== "windows" || agentId !== "codex" || signal.aborted) return;
      try {
        await this.installRunner(buildCodexDaemonStopCommand(program, "windows"), {
          timeoutMs: 5_000,
          signal,
          env,
        });
      } catch {
        // Older Codex builds lack `app-server daemon stop`; ignore best-effort failures.
      }
    };

    try {
      if (shouldDropBeforeSwap) {
        await this.hub.dropRuntime(agentId);
        stoppedBeforeUpdate = true;
      }
      const baseEnv = await this.buildServiceProxyEnv();
      const nodePlat: NodeJS.Platform =
        this.platform === "windows" ? "win32" : this.platform === "macos" ? "darwin" : "linux";
      const managerDirs = [
        ...(plan.managerBinDir ? [plan.managerBinDir] : []),
        ...externalManagerBinDirs(program, originInfo.resolvedProgram, this.platform),
      ];
      const env = managerDirs.length > 0 ? prependPathDirsEnv(baseEnv, managerDirs, nodePlat) : baseEnv;
      if (this.platform === "windows") {
        await stopCodexDaemonIfWindows(env);
        if (stoppedBeforeUpdate || agentId === "codex") {
          await sleepBrief(this.windowsUpdateSettleMs);
        }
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
        await stopCodexDaemonIfWindows(env);
        await sleepBrief(this.windowsUpdateRetryDelayMs);
        result = await executeUpdatePlan();
      }
      if (
        agentId === "codex" &&
        plan.method === "native" &&
        !signal.aborted &&
        (result.exitCode !== 0 || result.error !== undefined)
      ) {
        const detectedManager = detectCodexExternalManagerFromOutput(result.output);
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
          const fallbackCmd = buildExternalNodeManagerUpgradeCommand(
            detectedManager,
            "@openai/codex@latest",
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
        agentName: catalogAgent.name,
        commandSucceeded,
        commandError: result.error ?? null,
        installed: postInstalled,
        binaryCorrupted,
        corruptedError,
        previousVersion,
        postVersion,
        knownLatestVersion,
      });

      let restarted = false;
      let restartError: string | null = null;
      if (wasRunning && !binaryCorrupted && postInstalled && (classified.state === "succeeded" || stoppedBeforeUpdate)) {
        restartAttempted = true;
        try {
          const restartedEntry = await this.hub.restartAgent(agentId);
          if (restartedEntry && (restartedEntry.status === "error" || restartedEntry.status === "disabled")) {
            restarted = false;
            restartError =
              restartedEntry.last_error ?? `Failed to restart ${catalogAgent.name} (status: ${restartedEntry.status})`;
          } else {
            restarted = true;
          }
        } catch (err) {
          restarted = false;
          restartError = err instanceof Error ? err.message : String(err);
        }
      }
      this.hub.notifyAgentChanged(agentId);
      const updateOk = classified.state === "succeeded";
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
      try {
        if (wasRunning && stoppedBeforeUpdate && !restartAttempted && !binaryCorrupted) {
          await this.hub.restartAgent(agentId).catch(() => undefined);
          this.hub.notifyAgentChanged(agentId);
        }
      } finally {
        this.installing.delete(agentId);
      }
    }
  }
}
