/**
 * `HubPluginBridge`: unified bridge adapter between `HubRuntimeCoordinator` and the isolated
 * `PluginRuntimeBridge` (Plugin Host Worker / in-process Cordis test bridge).
 *
 * Owns:
 *  - `runtime_epoch` early-exit tombstones (`lastExitedEpochByAgent`) for cross-stream reordering
 *  - Worker crash/restart global recovery (`onHostStateChange`)
 *  - Initial & incremental `RuntimeSessionHints` sync (`autoTitleAllowedSessions`, `forkParents`, `resolvedInteractions`)
 *  - Live declarative `applyRuntimeSettings` forwarding
 *  - Unified `AgentHandlerFactory` routing (host Cordis driver plugins -> `PluginRuntimeBridge`)
 */

import type { Context } from "cordis";
import { AapError } from "@anywhere-labs/aap";

import { inheritedEnv } from "../../../common/child-env.js";
import {
  DEFAULT_PROXY_CONFIG,
  applyAgentProxyEnv,
  detectSystemProxy,
  type DetectedSystemProxy,
} from "../../../common/network-proxy.js";
import type { PluginRuntimeBridge } from "../../../plugin-host/bridge.js";
import { defaultSettingsResult, type PluginAgentExitedEvent, type RuntimeSettingsResult } from "../../../plugin-host/schemas.js";
import type { PluginHostSnapshot } from "../../../plugin-host/supervisor.js";
import type {
  RuntimeSessionHintsPatch,
  RuntimeSessionHintsSnapshot,
} from "../../../plugin-sdk/index.js";
import { applyLegacyLiveSettingsToProcess } from "../../../services/legacy-agent-settings-compat.js";
import type { StateDb } from "../../../storage/state-db.js";
import type { AgentHandle, AgentHandlerFactory } from "../agent-process.js";
import type { AgentDriverRegistryService } from "../drivers/registry.js";
import type { HubCatalogRegistry, ResolvedHubLaunchPlan } from "./hub-catalog-registry.js";
import type { HubSessionOverlay } from "./hub-session-overlay.js";
import { errMessage, noop, type AgentRuntime } from "./hub-types.js";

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

export interface HubPluginBridgeOptions {
  readonly stateDb: StateDb;
  readonly hostCordis?: Context;
  readonly catalogRegistry: HubCatalogRegistry;
  readonly overlay: HubSessionOverlay;
  readonly runtimes: Map<string, AgentRuntime>;
  readonly pendingPlanByAgent: Map<string, ResolvedHubLaunchPlan>;
  readonly getBridge: () => PluginRuntimeBridge;
  readonly hasLiveBridge: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  readonly injectedHandlerFactory?: AgentHandlerFactory;
  readonly isDisposed: () => boolean;
  readonly isSleeping: () => boolean;
  readonly runtimeFor: (agentId: string) => AgentRuntime;
  readonly broadcastAgent: (rt: AgentRuntime) => void;
  readonly startAgent: (rt: AgentRuntime) => Promise<void>;
  readonly invalidateInFlightStart: (rt: AgentRuntime) => void;
  readonly log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => void;
}

export class HubPluginBridge {
  private readonly stateDb: StateDb;
  private readonly hostCordis: Context | undefined;
  private readonly catalogRegistry: HubCatalogRegistry;
  private readonly overlay: HubSessionOverlay;
  private readonly runtimes: Map<string, AgentRuntime>;
  private readonly pendingPlanByAgent: Map<string, ResolvedHubLaunchPlan>;
  private readonly getBridge: () => PluginRuntimeBridge;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly detectSystemProxyFn: (() => Promise<DetectedSystemProxy>) | undefined;
  private readonly injectedHandlerFactory: AgentHandlerFactory | undefined;
  private readonly isDisposed: () => boolean;
  private readonly isSleeping: () => boolean;
  private readonly runtimeFor: (agentId: string) => AgentRuntime;
  private readonly broadcastAgent: (rt: AgentRuntime) => void;
  private readonly startAgent: (rt: AgentRuntime) => Promise<void>;
  private readonly invalidateInFlightStart: (rt: AgentRuntime) => void;
  private readonly log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => void;

  /**
   * Tombstone recording the latest `runtime_epoch` reported as exited by the isolated Worker.
   * Guards against cross-stream reordering where `notify_agent_exited(epoch)` arrives BEFORE
   * `startAgent()`'s RPC reply resolves on Core.
   */
  private readonly lastExitedEpochByAgent = new Map<string, { epoch: number; reason: string }>();
  private readonly agentsPendingWorkerRecovery = new Set<string>();
  private readonly bridgeUnsubscribers: Array<() => void> = [];
  private lastWorkerPid: number | null = null;
  private bridgeSubscribed = false;

  constructor(options: HubPluginBridgeOptions) {
    this.stateDb = options.stateDb;
    this.hostCordis = options.hostCordis;
    this.catalogRegistry = options.catalogRegistry;
    this.overlay = options.overlay;
    this.runtimes = options.runtimes;
    this.pendingPlanByAgent = options.pendingPlanByAgent;
    this.getBridge = options.getBridge;
    this.env = options.env;
    this.detectSystemProxyFn = options.detectSystemProxy;
    this.injectedHandlerFactory = options.injectedHandlerFactory;
    this.isDisposed = options.isDisposed;
    this.isSleeping = options.isSleeping;
    this.runtimeFor = options.runtimeFor;
    this.broadcastAgent = options.broadcastAgent;
    this.startAgent = options.startAgent;
    this.invalidateInFlightStart = options.invalidateInFlightStart;
    this.log = options.log;

    if (options.hasLiveBridge) {
      this.ensureBridgeSubscriptions();
    }
  }

  private get driverRegistry(): AgentDriverRegistryService | undefined {
    return this.hostCordis?.get("agentDrivers");
  }

  clearPendingRecovery(agentId: string): void {
    this.agentsPendingWorkerRecovery.delete(agentId);
  }

  dispose(): void {
    for (const unsub of this.bridgeUnsubscribers.splice(0)) {
      unsub();
    }
    this.agentsPendingWorkerRecovery.clear();
  }

  /** Subscribe once to `PluginRuntimeBridge` exit events & Worker crash/restart notifications. */
  ensureBridgeSubscriptions(): void {
    if (this.bridgeSubscribed || this.isDisposed()) return;
    this.bridgeSubscribed = true;
    const bridge = this.getBridge();
    const snap = bridge.getHostSnapshot();
    if (snap.state === "running" && snap.pid !== null) {
      this.lastWorkerPid = snap.pid;
    }
    this.bridgeUnsubscribers.push(
      bridge.onAgentExit((event) => this.handlePluginAgentExit(event)),
      bridge.onHostStateChange((nextSnapshot) => this.handleWorkerStateChange(nextSnapshot)),
    );
    if (bridge.onManifestChange) {
      this.bridgeUnsubscribers.push(bridge.onManifestChange(manifest => {
        this.catalogRegistry.updateManifest(manifest);
        const rt = this.runtimes.get(manifest.id);
        if (rt) this.broadcastAgent(rt);
      }));
    }
  }

  private handlePluginAgentExit(event: PluginAgentExitedEvent): void {
    const prev = this.lastExitedEpochByAgent.get(event.agentId);
    if (!prev || event.runtimeEpoch >= prev.epoch) {
      this.lastExitedEpochByAgent.set(event.agentId, {
        epoch: event.runtimeEpoch,
        reason: event.reason,
      });
    }
    const rt = this.runtimes.get(event.agentId);
    if (
      rt &&
      rt.backedByPluginBridge &&
      rt.activeRuntimeEpoch === event.runtimeEpoch &&
      rt.forcePluginExit
    ) {
      const fire = rt.forcePluginExit;
      rt.forcePluginExit = null;
      fire(event.reason);
    }
  }

  private handleWorkerStateChange(snapshot: PluginHostSnapshot): void {
    if (this.isDisposed()) return;
    const prevPid = this.lastWorkerPid;

    const invalidateAllPluginRuntimes = (reason: string) => {
      this.lastExitedEpochByAgent.clear();
      for (const rt of this.runtimes.values()) {
        if (!rt.backedByPluginBridge) continue;
        const wasActive =
          rt.process.status === "running" ||
          rt.process.status === "starting" ||
          rt.startPromise !== null;
        if (wasActive && this.catalogRegistry.isEnabled(rt.id) && !this.isSleeping()) {
          this.agentsPendingWorkerRecovery.add(rt.id);
        }
        this.invalidateInFlightStart(rt);
        const fire = rt.forcePluginExit;
        rt.forcePluginExit = null;
        rt.activeRuntimeEpoch = null;
        if (fire) {
          fire(reason);
        } else if (rt.process.status === "running" || rt.process.status === "starting") {
          void rt.process.stop().catch(noop);
        }
      }
    };

    if (
      snapshot.state === "restarting" ||
      snapshot.state === "failed" ||
      snapshot.state === "stopped"
    ) {
      invalidateAllPluginRuntimes(snapshot.lastError ?? `Plugin Host ${snapshot.state}`);
      return;
    }

    if (snapshot.state === "running") {
      const pidChanged = prevPid !== null && snapshot.pid !== null && snapshot.pid !== prevPid;
      if (snapshot.pid !== null) {
        this.lastWorkerPid = snapshot.pid;
      }
      if (pidChanged) {
        invalidateAllPluginRuntimes("Plugin Host restarted with new worker process");
      }
      if (pidChanged || this.agentsPendingWorkerRecovery.size > 0) {
        const toRecover = [...this.agentsPendingWorkerRecovery];
        this.log("info", "Plugin Host ready after restart; recovering active agents", {
          pid: snapshot.pid,
          agents: toRecover,
        });
        void this.recoverAfterWorkerRestart(toRecover);
      }
    }
  }

  private async recoverAfterWorkerRestart(agentIds: readonly string[]): Promise<void> {
    if (this.isDisposed()) return;
    await this.catalogRegistry.refreshCatalog().catch(noop);
    if (this.isDisposed() || this.isSleeping()) return;
    for (const id of agentIds) {
      if (!this.catalogRegistry.isEnabled(id)) {
        this.agentsPendingWorkerRecovery.delete(id);
        continue;
      }
      const rt = this.runtimeFor(id);
      this.broadcastAgent(rt);
      void this.startAgent(rt)
        .then(() => {
          this.agentsPendingWorkerRecovery.delete(id);
        })
        .catch((err) => {
          this.log("warn", "agent recovery after Plugin Host restart failed", {
            agent_id: id,
            error: errMessage(err),
          });
        });
    }
  }

  /** Build the initial read-only `RuntimeSessionHintsSnapshot` pushed to a plugin on startup. */
  buildInitialSessionHints(agentId: string): RuntimeSessionHintsSnapshot {
    const autoTitleEnabled = this.catalogRegistry.effectiveAutoTitle(agentId) === true;
    const autoTitleAllowedSessions: string[] = [];
    const forkParents: Record<string, string> = {};
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      if (this.stateDb.canAutoTitleSession(meta.id)) {
        autoTitleAllowedSessions.push(meta.native_session_id);
      }
      if (meta.forked_from) {
        const prefix = `${agentId}:`;
        const parentNative = meta.forked_from.startsWith(prefix)
          ? meta.forked_from.slice(prefix.length)
          : meta.forked_from;
        forkParents[meta.native_session_id] = parentNative;
      }
    }
    const resolvedInteractions = this.overlay.collectResolvedInteractionsForAgent(agentId);
    return {
      autoTitleEnabled,
      autoTitleAllowedSessions,
      forkParents,
      resolvedInteractions,
    };
  }

  /** Best-effort incremental session-hints push to a live plugin-backed runtime. */
  pushSessionHintsPatch(agentId: string, patch: RuntimeSessionHintsPatch): void {
    if (this.isDisposed()) return;
    const rt = this.runtimes.get(agentId);
    if (!rt || !rt.backedByPluginBridge || rt.process.status !== "running" || rt.activeRuntimeEpoch === null) return;
    const bridge = this.getBridge();
    void bridge
      .updateAgentRuntime({ agentId, expectedEpoch: rt.activeRuntimeEpoch, hintsPatch: patch })
      .catch(() => undefined);
  }

  /** Push live declarative settings updates to a running plugin runtime without guessing restart semantics. */
  async applyRuntimeSettings(
    agentId: string,
    settingsDelta: Record<string, unknown>,
    hintsPatch?: RuntimeSessionHintsPatch,
  ): Promise<RuntimeSettingsResult> {
    const rt = this.runtimes.get(agentId);
    if (!rt || rt.process.status !== "running") {
      return { restartRequired: false };
    }
    if (rt.backedByPluginBridge) {
      const bridge = this.getBridge();
      if (rt.activeRuntimeEpoch === null) throw new AapError("cancelled", "Agent runtime is no longer available");
      return bridge.updateAgentRuntime({
        agentId, expectedEpoch: rt.activeRuntimeEpoch, hintsPatch,
        ...(Object.keys(settingsDelta).length ? { settings: settingsDelta } : {}),
      });
    }
    // Non-bridge injected-factory test runtime fallback: apply live hooks & inspect schema.
    applyLegacyLiveSettingsToProcess(rt.process, settingsDelta);
    const schema = this.catalogRegistry.manifestOf(agentId)?.settingsSchema ?? [];
    return defaultSettingsResult(schema, settingsDelta);
  }

  buildUnifiedHandlerFactory(): AgentHandlerFactory {
    if (this.injectedHandlerFactory) {
      return this.injectedHandlerFactory;
    }

    const factory: AgentHandlerFactory = async (input) => {
      const { spec, title, defaultCwd, initialCatalog, dshAutoStart, signal } = input;

      // 1. Honor explicit Cordis driver plugins mounted on `host.cordis` (e.g. test drivers).
      const hostDriver = this.driverRegistry?.resolve(spec);
      if (hostDriver) {
        const inner = this.driverRegistry!.createHandlerFactory();
        return inner(input);
      }

      // 2. Unified production execution path: isolated Plugin Host via `PluginRuntimeBridge`.
      if (signal?.aborted) {
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      this.ensureBridgeSubscriptions();
      const bridge = this.getBridge();
      await bridge.ready;

      const plan = this.pendingPlanByAgent.get(spec.agentId);
      const effectiveProxy = spec.proxy ?? DEFAULT_PROXY_CONFIG;
      const resolveSystemProxy =
        this.driverRegistry?.detectSystemProxy ??
        this.detectSystemProxyFn ??
        (() => detectSystemProxy({ forceRefresh: true }));
      const systemProxy =
        effectiveProxy.mode === "system"
          ? await resolveSystemProxy().catch(() => NO_SYSTEM_PROXY)
          : NO_SYSTEM_PROXY;
      if (signal?.aborted) {
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      const launchEnv = envToStringRecord(
        applyAgentProxyEnv(
          inheritedEnv(this.env ?? process.env),
          effectiveProxy,
          systemProxy,
          plan ? plan.env : spec.env,
        ),
      );
      const launchMode = dshAutoStart === false ? "background_reconnect" : "interactive";
      const sessionHints = this.buildInitialSessionHints(spec.agentId);

      const started = await bridge.startAgent({
        agentId: spec.agentId,
        title,
        defaultCwd,
        command: plan ? plan.command : spec.command,
        args: plan ? plan.args : spec.args,
        env: launchEnv,
        settings: plan ? plan.settings : this.catalogRegistry.effectivePluginSettings(spec.agentId),
        launchMode,
        ...(initialCatalog ? { initialCatalog } : {}),
        sessionHints,
        ...(plan?.customLaunch ? { customLaunch: plan.customLaunch } : {}),
        ...(signal ? { signal } : {}),
      });

      const rt = this.runtimes.get(spec.agentId);
      const exitCallbacks = new Set<(reason: string) => void>();
      let exitedReason: string | null = null;

      const fireExit = (reason: string) => {
        if (exitedReason !== null) return;
        exitedReason = reason;
        if (rt && rt.activeRuntimeEpoch === started.runtimeEpoch) {
          rt.activeRuntimeEpoch = null;
          rt.forcePluginExit = null;
        }
        for (const cb of [...exitCallbacks]) {
          try {
            cb(reason);
          } catch {
            // isolate
          }
        }
        exitCallbacks.clear();
      };

      // Tombstone check: handle the cross-stream race where `notify_agent_exited(epoch)`
      // arrived BEFORE `startAgent()`'s response settled on Connector Core.
      const tombstone = this.lastExitedEpochByAgent.get(spec.agentId);
      if (tombstone && tombstone.epoch >= started.runtimeEpoch) {
        if (rt && rt.activeRuntimeEpoch === started.runtimeEpoch) {
          rt.activeRuntimeEpoch = null;
          rt.forcePluginExit = null;
        }
        await bridge
          .stopAgent(spec.agentId, { expectedEpoch: started.runtimeEpoch })
          .catch(() => undefined);
        throw new AapError("internal", tombstone.reason, {
          retryable: true,
          details: { reason: "agent_early_exit", runtime_epoch: started.runtimeEpoch },
        });
      }

      if (rt) {
        rt.backedByPluginBridge = true;
        rt.activeRuntimeEpoch = started.runtimeEpoch;
        rt.forcePluginExit = fireExit;
      }

      const handler = bridge.createRemoteAapHandler(spec.agentId);
      const handle: AgentHandle = {
        handler,
        protocolVersion: started.protocolVersion,
        ...(started.supportsRestartCheck
          ? { canRestart: () => bridge.canRestartAgent(spec.agentId, started.runtimeEpoch) }
          : {}),
        close: async () => {
          exitCallbacks.clear();
          // Guard against stale late closes killing a newer runtime epoch on the Worker.
          if (exitedReason !== null) return;
          if (
            rt &&
            rt.activeRuntimeEpoch !== null &&
            rt.activeRuntimeEpoch !== started.runtimeEpoch
          ) {
            return;
          }
          if (rt && rt.activeRuntimeEpoch === started.runtimeEpoch) {
            rt.activeRuntimeEpoch = null;
            rt.forcePluginExit = null;
          }
          await bridge
            .stopAgent(spec.agentId, { expectedEpoch: started.runtimeEpoch })
            .catch(() => undefined);
        },
        onExit: (cb) => {
          if (exitedReason !== null) {
            const reason = exitedReason;
            queueMicrotask(() => cb(reason));
            return () => undefined;
          }
          exitCallbacks.add(cb);
          return () => {
            exitCallbacks.delete(cb);
          };
        },
      };
      return handle;
    };

    factory.resolveStartupTimeoutMs = async (spec, defaultMs) => {
      const hostDriver = this.driverRegistry?.resolve(spec);
      if (hostDriver) {
        const inner = this.driverRegistry!.createHandlerFactory();
        return inner.resolveStartupTimeoutMs
          ? inner.resolveStartupTimeoutMs(spec, defaultMs)
          : defaultMs;
      }
      const bridge = this.getBridge();
      await bridge.ready;
      const plan = this.pendingPlanByAgent.get(spec.agentId);
      const timeoutEnv = envToStringRecord(
        applyAgentProxyEnv(
          inheritedEnv(this.env ?? process.env),
          spec.proxy ?? DEFAULT_PROXY_CONFIG,
          NO_SYSTEM_PROXY,
          plan ? plan.env : spec.env,
        ),
      );
      return bridge
        .resolveStartupTimeout(spec.agentId, defaultMs, {
          args: plan ? plan.args : spec.args,
          env: timeoutEnv,
        })
        .catch(() => defaultMs);
    };

    return factory;
  }
}
