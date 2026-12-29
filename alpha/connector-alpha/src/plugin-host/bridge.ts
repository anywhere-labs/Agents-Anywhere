/**
 * `PluginRuntimeBridge`: single unified interface between Connector Core (`MultiAgentAapHub` /
 * `AgentsService`) and the Cordis Agent Plugin Host.
 *
 * - Production (`ConnectorHost`): `createWorkerPluginBridge(...)` delegates over `LocalRouterHost`
 *   to the isolated Plugin Host subprocess (`PluginHostService`).
 * - Lightweight standalone unit tests (no subprocess spawn): `createInProcessPluginBridge(...)`
 *   mounts the exact same `AgentPlatformService` + `PluginLoaderService` + 19 built-in plugins
 *   in an in-memory Cordis `Context` and implements the identical contract.
 */

import path from "node:path";

import { Context } from "cordis";
import { AapError, type AapHandler } from "@anywhere-labs/aap";

import { inheritedEnv } from "../common/child-env.js";
import type {
  AgentAuthCheckResult,
  AgentBeforeUpdateResult,
  AgentLaunchMode,
  AgentPluginManifest,
  AgentProbeContext,
  AgentProbeResult,
  AgentSignOutResult,
  AgentUpdateCheckResult,
  AgentUsageSnapshot,
  InitialAgentCatalog,
  PluginActionResult,
  PluginAddonStatus,
  RuntimeSessionHintsPatch,
  RuntimeSessionHintsSnapshot,
} from "../plugin-sdk/index.js";
import {
  AapStdioPluginService,
  AcpRuntimePluginService,
  ConfigUtilsPluginService,
  createDefaultBuiltinPlugins,
  getReservedBuiltinAgentIds,
  HostRuntimePluginService,
  PluginKvService,
  UpdateUtilsPluginService,
} from "../plugins/index.js";
import type {
  AgentConfigApplyInput,
  AgentConfigDiffResult,
  AgentConfigInspection,
} from "../runtime/agent-config/types.js";
import type { AgentInstallMethod, AgentPlatform } from "../runtime/agents/agent-catalog.js";
import type { StateDb } from "../storage/state-db.js";
import {
  createRemoteAapHandler,
  dispatchAapStream,
  dispatchAapUnary,
  type AapStreamMethod,
  type AapUnaryMethod,
  type RemoteAapHandlerOptions,
} from "./aap-proxy.js";
import { AgentPlatformService, type AgentStartResult } from "./agent-platform-service.js";
import type { PluginRuntimeClient } from "./client.js";
import { PluginLoaderService, type BuiltinPluginPackage } from "./plugin-loader.js";
import type {
  CustomAgentLaunchSpec,
  PluginAgentExitedEvent,
  RuntimeSettingsResult,
  PluginSummary,
} from "./schemas.js";
import type { PluginHostSnapshot } from "./supervisor.js";

export interface PluginBridgeStartAgentParams {
  readonly agentId: string;
  readonly title: string;
  readonly defaultCwd: string;
  readonly command?: string | null;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly settings?: Record<string, unknown>;
  readonly launchMode?: AgentLaunchMode;
  readonly initialCatalog?: InitialAgentCatalog;
  readonly sessionHints?: RuntimeSessionHintsSnapshot;
  readonly customLaunch?: CustomAgentLaunchSpec;
  readonly signal?: AbortSignal;
}

export interface PluginBridgeAuthCheckOptions {
  readonly installed?: boolean;
  readonly program?: string | null;
  readonly env?: Record<string, string>;
  readonly settings?: Record<string, unknown>;
  readonly activeProvider?: { readonly name: string; readonly hasKey: boolean; readonly official: boolean } | null;
  readonly runtimeDescriptor?: Record<string, unknown>;
  readonly cachedUsage?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface PluginBridgeSignOutOptions {
  readonly expectedEpoch?: number | null;
  readonly program?: string | null;
  readonly env?: Record<string, string>;
  readonly settings?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface PluginBridgeUpdateCheckOptions {
  readonly platform?: AgentPlatform;
  readonly env?: Record<string, string>;
  readonly program?: string | null;
  readonly currentVersion?: string | null;
  readonly availableMethods?: readonly {
    readonly id: AgentInstallMethod["id"];
    readonly command: string;
    readonly available: boolean;
  }[];
  readonly externalNpmAvailable?: boolean;
  readonly planOnly?: boolean;
  readonly settings?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface PluginBridgePrepareUpdateOptions {
  readonly platform?: AgentPlatform;
  readonly env?: Record<string, string>;
  readonly program?: string | null;
  readonly settings?: Record<string, unknown>;
  readonly execute?: boolean;
  readonly signal?: AbortSignal;
}

export interface PluginRuntimeBridge {
  readonly mode: "worker" | "in_process";
  readonly ready: Promise<void>;
  listCatalog(): Promise<readonly AgentPluginManifest[]>;
  listPlugins(): Promise<readonly PluginSummary[]>;
  enablePlugin(pluginId: string): Promise<PluginSummary>;
  disablePlugin(pluginId: string): Promise<PluginSummary>;
  reloadPlugin(pluginId: string): Promise<PluginSummary>;
  rescanPlugins(opts?: {
    readonly reloadPluginId?: string;
    readonly removePluginId?: string;
  }): Promise<readonly PluginSummary[]>;
  exitSafeMode(): Promise<PluginHostSnapshot>;
  probeAgent(agentId: string, ctx: AgentProbeContext): Promise<AgentProbeResult>;
  resolveStartupTimeout(
    agentId: string,
    defaultMs: number,
    opts?: { args?: readonly string[]; env?: Record<string, string> },
  ): Promise<number>;
  startAgent(
    params: PluginBridgeStartAgentParams,
  ): Promise<AgentStartResult>;
  updateAgentRuntime(params: {
    agentId: string;
    expectedEpoch?: number;
    settings?: Record<string, unknown>;
    hintsPatch?: RuntimeSessionHintsPatch;
  }): Promise<RuntimeSettingsResult>;
  canRestartAgent(agentId: string, runtimeEpoch: number): Promise<boolean>;
  stopAgent(agentId: string, opts?: { expectedEpoch?: number }): Promise<void>;
  createRemoteAapHandler(agentId: string, options?: RemoteAapHandlerOptions): AapHandler;
  getAddonStatus(
    agentId: string,
    opts?: { env?: Record<string, string>; settings?: Record<string, unknown> },
  ): Promise<PluginAddonStatus | null>;
  invokeAction(
    agentId: string,
    actionId: string,
    opts?: {
      input?: Record<string, unknown>;
      expectedEpoch?: number | null;
      env?: Record<string, string>;
      settings?: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ): Promise<PluginActionResult>;
  readUsage(
    agentId: string,
    opts?: { env?: Record<string, string>; program?: string | null; refresh?: boolean },
  ): Promise<AgentUsageSnapshot>;
  checkAuthStatus(
    agentId: string,
    opts?: PluginBridgeAuthCheckOptions,
  ): Promise<AgentAuthCheckResult>;
  signOutAgent(
    agentId: string,
    opts?: PluginBridgeSignOutOptions,
  ): Promise<AgentSignOutResult>;
  finishAgentOperation: PluginRuntimeClient["finishAgentOperation"];
  checkAgentUpdate(
    agentId: string,
    opts?: PluginBridgeUpdateCheckOptions,
  ): Promise<AgentUpdateCheckResult>;
  prepareAgentUpdate(
    agentId: string,
    opts?: PluginBridgePrepareUpdateOptions,
  ): Promise<AgentBeforeUpdateResult>;
  inspectConfig(agentId: string, env?: Record<string, string>): Promise<AgentConfigInspection>;
  diffConfig(
    agentId: string,
    input: AgentConfigApplyInput,
    env?: Record<string, string>,
  ): Promise<AgentConfigDiffResult>;
  applyConfig: PluginRuntimeClient["applyConfig"];
  restoreConfig: PluginRuntimeClient["restoreConfig"];
  listMcp: PluginRuntimeClient["listMcp"];
  diffMcp: PluginRuntimeClient["diffMcp"];
  applyMcp: PluginRuntimeClient["applyMcp"];
  removeMcp: PluginRuntimeClient["removeMcp"];
  onAgentExit(listener: (event: PluginAgentExitedEvent) => void): () => void;
  onManifestChange?: PluginRuntimeClient["onManifestChange"];
  onHostStateChange(listener: (snapshot: PluginHostSnapshot) => void): () => void;
  getHostSnapshot(): PluginHostSnapshot;
  dispose(): Promise<void>;
}

export interface WorkerPluginBridgeOptions {
  readonly getClient: () => PluginRuntimeClient;
  readonly getSnapshot: () => PluginHostSnapshot;
  readonly onAgentExit: (listener: (event: PluginAgentExitedEvent) => void) => () => void;
  readonly onHostStateChange: (listener: (snapshot: PluginHostSnapshot) => void) => () => void;
  readonly onSetPluginDisabled?: (pluginId: string, disabled: boolean) => void;
  readonly onExitSafeMode?: () => Promise<PluginHostSnapshot>;
}

/** Production bridge delegating all operations to the isolated Plugin Host subprocess over MeshCall. */
export function createWorkerPluginBridge(options: WorkerPluginBridgeOptions): PluginRuntimeBridge {
  const client = () => options.getClient();
  return {
    mode: "worker",
    ready: Promise.resolve(),
    listCatalog: () => client().listCatalog(),
    listPlugins: () => client().listPlugins(),
    async enablePlugin(pluginId) {
      const summary = await client().enablePlugin(pluginId);
      options.onSetPluginDisabled?.(pluginId, false);
      return summary;
    },
    async disablePlugin(pluginId) {
      const summary = await client().disablePlugin(pluginId);
      options.onSetPluginDisabled?.(pluginId, true);
      return summary;
    },
    reloadPlugin: (pluginId) => client().reloadPlugin(pluginId),
    async rescanPlugins(opts) {
      const list = await client().rescanPlugins(opts);
      if (opts?.removePluginId) {
        options.onSetPluginDisabled?.(opts.removePluginId, false);
      }
      return list;
    },
    async exitSafeMode() {
      if (options.onExitSafeMode) {
        return options.onExitSafeMode();
      }
      return options.getSnapshot();
    },
    probeAgent: (agentId, ctx) => client().probeAgent(agentId, ctx),
    resolveStartupTimeout: (agentId, defaultMs, opts) =>
      client().resolveStartupTimeout(agentId, defaultMs, opts),
    async startAgent(params) {
      const res = await client().startAgent(params, null);
      return {
        agentId: res.agent_id,
        protocolVersion: res.protocol_version,
        runtimeEpoch: res.runtime_epoch,
        supportsRestartCheck: res.supports_restart_check === true,
      };
    },
    async updateAgentRuntime(params) {
      const res = await client().updateAgentRuntime(params);
      return {
        restartRequired: res.restart_required,
        ...(res.activation ? { activation: res.activation } : {}),
        ...(res.activation_by_key ? { activationByKey: res.activation_by_key } : {}),
      };
    },
    canRestartAgent: (id, epoch) => client().canRestartAgent(id, epoch),
    stopAgent: (agentId, opts) => client().stopAgent(agentId, opts),
    createRemoteAapHandler: (agentId, opts) => client().createRemoteAapHandler(agentId, opts),
    getAddonStatus: (agentId, opts) => client().getAddonStatus(agentId, opts),
    invokeAction: (agentId, actionId, opts) => client().invokeAction(agentId, actionId, opts),
    readUsage: (agentId, opts) => client().readUsage(agentId, opts),
    checkAuthStatus: (agentId, opts) => client().checkAuthStatus(agentId, opts),
    signOutAgent: (agentId, opts) => client().signOutAgent(agentId, opts),
    finishAgentOperation: (...args) => client().finishAgentOperation(...args),
    checkAgentUpdate: (agentId, opts) => client().checkAgentUpdate(agentId, opts),
    prepareAgentUpdate: (agentId, opts) => client().prepareAgentUpdate(agentId, opts),
    inspectConfig: (agentId, env) => client().inspectConfig(agentId, env),
    diffConfig: (agentId, input, env) => client().diffConfig(agentId, input, env),
    applyConfig: (...args) => client().applyConfig(...args),
    restoreConfig: (...args) => client().restoreConfig(...args),
    listMcp: (...args) => client().listMcp(...args),
    diffMcp: (...args) => client().diffMcp(...args),
    applyMcp: (...args) => client().applyMcp(...args),
    removeMcp: (...args) => client().removeMcp(...args),
    onAgentExit: (listener) => options.onAgentExit(listener),
    onManifestChange: (listener) => client().onManifestChange(listener),
    onHostStateChange: (listener) => options.onHostStateChange(listener),
    getHostSnapshot: () => options.getSnapshot(),
    dispose: async () => undefined,
  };
}

export interface InProcessPluginBridgeOptions {
  readonly dataDir: string;
  readonly stateDb?: StateDb;
  readonly env?: NodeJS.ProcessEnv;
  readonly builtinModules?: readonly BuiltinPluginPackage[];
  readonly loadDefaultBuiltins?: boolean;
  readonly userPluginDirs?: readonly string[];
  readonly disabledPluginIds?: readonly string[];
  readonly allowBuiltinOverride?: boolean;
}

function defaultHostPlatform(): AgentPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

/**
 * Lightweight in-process implementation of `PluginRuntimeBridge` mounting the exact same
 * `AgentPlatformService` + `PluginLoaderService` + 19 built-in plugins inside a local Cordis tree.
 * Used exclusively by standalone unit tests that instantiate `MultiAgentAapHub` / `AgentsService`
 * without starting `ConnectorHost` + `PluginHostSupervisor`.
 */
export function createInProcessPluginBridge(
  options: InProcessPluginBridgeOptions,
): PluginRuntimeBridge {
  const rootCtx = new Context();
  const exitListeners = new Set<(event: PluginAgentExitedEvent) => void>();
  const manifestListeners = new Set<(manifest: AgentPluginManifest) => void>();
  const stateListeners = new Set<(snapshot: PluginHostSnapshot) => void>();
  const fallbackKv = new Map<string, string>();
  const baseEnv = inheritedEnv(options.env ?? process.env);

  let disposed = false;
  let platform: AgentPlatformService | null = null;
  let loader: PluginLoaderService | null = null;

  const snapshot = (): PluginHostSnapshot => ({
    state: disposed ? "stopped" : platform ? "running" : "starting",
    pid: process.pid,
    instanceId: "in-process-plugin-host",
    safeMode: false,
    restartCount: 0,
    lastError: null,
  });

  const mergeEnv = (overlay?: NodeJS.ProcessEnv | Record<string, string>): Record<string, string> => {
    if (
      overlay &&
      ("PATH" in overlay || "Path" in overlay || "HOME" in overlay || "USERPROFILE" in overlay)
    ) {
      // Caller already computed a full resolved launch/runtime env (including proxy stripping for `direct` mode).
      return inheritedEnv(overlay);
    }
    const combined: NodeJS.ProcessEnv = { ...baseEnv };
    if (overlay) {
      for (const [k, v] of Object.entries(overlay)) {
        if (v !== undefined) combined[k] = v;
      }
    }
    return inheritedEnv(combined);
  };

  const ready = (async () => {
    const ap = await rootCtx.use(AgentPlatformService, {
      onManifestChange: (manifest) => {
        for (const listener of manifestListeners) listener(manifest);
      },
      reservedBuiltinIds: getReservedBuiltinAgentIds(),
      allowBuiltinOverride: options.allowBuiltinOverride === true,
    });
    ap.onAgentExit((ev) => {
      for (const cb of [...exitListeners]) {
        try {
          cb(ev);
        } catch {
          // isolate listener errors
        }
      }
    });
    await rootCtx.use(HostRuntimePluginService, {
      bundledNodeBin: process.env.AA_BUNDLED_NODE_BIN?.trim() || null,
      nodeBin: process.env.AA_NODE_BIN?.trim() || null,
      codexBridgeBin: process.env.AA_CODEX_BRIDGE_BIN?.trim() || null,
    });
    await rootCtx.use(PluginKvService, {
      backend: {
        get: async (pluginId, key) => {
          const fullKey = `plugin_kv:${pluginId}:${key}`;
          if (options.stateDb) {
            const v = options.stateDb.getKv<string>(fullKey);
            return typeof v === "string" ? v : null;
          }
          return fallbackKv.get(fullKey) ?? null;
        },
        set: async (pluginId, key, value) => {
          const fullKey = `plugin_kv:${pluginId}:${key}`;
          if (options.stateDb) {
            if (value === null) options.stateDb.deleteKv(fullKey);
            else options.stateDb.setKv(fullKey, value);
            return;
          }
          if (value === null) fallbackKv.delete(fullKey);
          else fallbackKv.set(fullKey, value);
        },
      },
    });
    await rootCtx.use(AcpRuntimePluginService);
    await rootCtx.use(ConfigUtilsPluginService, { dataDir: options.dataDir });
    await rootCtx.use(UpdateUtilsPluginService);
    await rootCtx.use(AapStdioPluginService);

    const modules =
      options.builtinModules ??
      (options.loadDefaultBuiltins !== false ? createDefaultBuiltinPlugins() : []);
    const pl = await rootCtx.use(PluginLoaderService, {
      builtinModules: modules,
      userDirs: options.userPluginDirs ?? [path.join(options.dataDir, "plugins")],
      safeMode: false,
      ...(options.disabledPluginIds ? { disabledPluginIds: options.disabledPluginIds } : {}),
    });

    if (disposed) {
      await rootCtx.fiber.dispose().catch(() => undefined);
      return;
    }
    platform = ap;
    loader = pl;
  })();

  const ensureReady = async (): Promise<{ ap: AgentPlatformService; pl: PluginLoaderService }> => {
    await ready;
    if (disposed || !platform || !loader) {
      throw new AapError("internal", "In-process PluginRuntimeBridge is disposed", { retryable: false });
    }
    return { ap: platform, pl: loader };
  };

  return {
    mode: "in_process",
    ready,
    async listCatalog() {
      const { ap } = await ensureReady();
      return ap.listCatalog();
    },
    async listPlugins() {
      const { pl } = await ensureReady();
      return pl.listPlugins();
    },
    async enablePlugin(pluginId) {
      const { pl } = await ensureReady();
      return pl.enablePlugin(pluginId);
    },
    async disablePlugin(pluginId) {
      const { pl } = await ensureReady();
      return pl.disablePlugin(pluginId);
    },
    async reloadPlugin(pluginId) {
      const { pl } = await ensureReady();
      return pl.reloadPlugin(pluginId);
    },
    async rescanPlugins(opts) {
      const { pl } = await ensureReady();
      return pl.rescanUserPlugins(opts);
    },
    async exitSafeMode() {
      return snapshot();
    },
    async probeAgent(agentId, ctx) {
      const { ap } = await ensureReady();
      return ap.probeAgent(agentId, { ...ctx, env: mergeEnv(ctx.env) });
    },
    async resolveStartupTimeout(agentId, defaultMs, opts = {}) {
      const { ap } = await ensureReady();
      if (!ap.hasAgent(agentId)) return defaultMs;
      return ap.resolveStartupTimeoutMs(agentId, defaultMs, {
        ...(opts.args ? { args: opts.args } : {}),
        env: mergeEnv(opts.env),
      });
    },
    async startAgent(params) {
      const { ap } = await ensureReady();
      return ap.startAgent(params.agentId, {
        title: params.title,
        defaultCwd: params.defaultCwd,
        ...(params.command !== undefined ? { command: params.command } : {}),
        args: params.args ?? [],
        env: mergeEnv(params.env),
        settings: params.settings ?? {},
        ...(params.launchMode !== undefined ? { launchMode: params.launchMode } : {}),
        ...(params.initialCatalog !== undefined ? { initialCatalog: params.initialCatalog } : {}),
        ...(params.sessionHints !== undefined ? { sessionHints: params.sessionHints } : {}),
        ...(params.customLaunch !== undefined ? { customLaunch: params.customLaunch } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });
    },
    async updateAgentRuntime(params) {
      const { ap } = await ensureReady();
      return ap.updateAgentRuntime(params.agentId, {
        expectedEpoch: params.expectedEpoch,
        ...(params.settings !== undefined ? { settings: params.settings } : {}),
        ...(params.hintsPatch !== undefined ? { hintsPatch: params.hintsPatch } : {}),
      });
    },
    async canRestartAgent(agentId, runtimeEpoch) {
      const { ap } = await ensureReady();
      return ap.canRestartAgent(agentId, runtimeEpoch);
    },
    async stopAgent(agentId, opts) {
      if (disposed) return;
      const { ap } = await ensureReady();
      await ap.stopAgent(agentId, opts);
    },
    createRemoteAapHandler(agentId, handlerOptions = {}) {
      return createRemoteAapHandler(
        {
          callUnary: async (
            id: string,
            method: AapUnaryMethod,
            params: Record<string, unknown>,
            signal?: AbortSignal,
          ) => {
            const { ap } = await ensureReady();
            const handler = ap.getLiveHandler(id);
            return dispatchAapUnary(handler, method, params, signal);
          },
          callStream: async function* (
            id: string,
            method: AapStreamMethod,
            params: Record<string, unknown>,
            signal?: AbortSignal,
          ) {
            const { ap } = await ensureReady();
            const handler = ap.getLiveHandler(id);
            yield* dispatchAapStream(handler, method, params, signal);
          },
        },
        agentId,
        handlerOptions,
      );
    },
    async getAddonStatus(agentId, opts = {}) {
      const { ap } = await ensureReady();
      return ap.getAddonStatus(agentId, {
        env: mergeEnv(opts.env),
        settings: opts.settings ?? {},
      });
    },
    async invokeAction(agentId, actionId, opts = {}) {
      const { ap } = await ensureReady();
      return ap.invokeAction(agentId, actionId, opts.input ?? {}, {
        env: mergeEnv(opts.env),
        settings: opts.settings ?? {},
        ...(opts.signal ? { signal: opts.signal } : {}),
      }, opts.expectedEpoch);
    },
    async readUsage(agentId, opts = {}) {
      const { ap } = await ensureReady();
      return ap.readUsage(agentId, {
        env: mergeEnv(opts.env),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.refresh !== undefined ? { refresh: opts.refresh } : {}),
      });
    },
    async checkAuthStatus(agentId, opts = {}) {
      const { ap } = await ensureReady();
      return ap.checkAuthStatus(agentId, {
        env: mergeEnv(opts.env),
        ...(opts.installed !== undefined ? { installed: opts.installed } : {}),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
        ...(opts.activeProvider !== undefined ? { activeProvider: opts.activeProvider } : {}),
        ...(opts.runtimeDescriptor !== undefined
          ? {
              runtimeDescriptor: opts.runtimeDescriptor as unknown as NonNullable<
                Parameters<AgentPlatformService["checkAuthStatus"]>[1]["runtimeDescriptor"]
              >,
            }
          : {}),
        ...(opts.cachedUsage !== undefined ? { cachedUsage: opts.cachedUsage } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    },
    async signOutAgent(agentId, opts = {}) {
      const { ap } = await ensureReady();
      return ap.signOutAgent(agentId, {
        env: mergeEnv(opts.env),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }, opts.expectedEpoch);
    },
    async finishAgentOperation(...args) {
      const { ap } = await ensureReady();
      return ap.finishAgentOperation(...args);
    },
    async checkAgentUpdate(agentId, opts = {}) {
      const { ap } = await ensureReady();
      return ap.checkAgentUpdate(agentId, {
        platform: opts.platform ?? defaultHostPlatform(),
        env: mergeEnv(opts.env),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.currentVersion !== undefined ? { currentVersion: opts.currentVersion } : {}),
        ...(opts.availableMethods !== undefined ? { availableMethods: opts.availableMethods } : {}),
        ...(opts.externalNpmAvailable !== undefined
          ? { externalNpmAvailable: opts.externalNpmAvailable }
          : {}),
        ...(opts.planOnly !== undefined ? { planOnly: opts.planOnly } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    },
    async prepareAgentUpdate(agentId, opts = {}) {
      const { ap } = await ensureReady();
      return ap.prepareAgentUpdate(agentId, {
        platform: opts.platform ?? defaultHostPlatform(),
        env: mergeEnv(opts.env),
        ...(opts.program !== undefined ? { program: opts.program } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
        ...(opts.execute !== undefined ? { execute: opts.execute } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    },
    async inspectConfig(agentId, env) {
      const { ap } = await ensureReady();
      return ap.inspectConfig(agentId, mergeEnv(env));
    },
    async diffConfig(agentId, input, env) {
      const { ap } = await ensureReady();
      return ap.diffConfig(agentId, input, mergeEnv(env));
    },
    async applyConfig(agentId, input, env, expectedEpoch) {
      const { ap } = await ensureReady();
      return ap.applyConfig(agentId, input, mergeEnv(env), expectedEpoch);
    },
    async restoreConfig(agentId, env, expectedEpoch) {
      const { ap } = await ensureReady();
      return ap.restoreConfig(agentId, mergeEnv(env), expectedEpoch);
    },
    async listMcp(agentId, scope, opts = {}) {
      const { ap } = await ensureReady();
      return ap.listMcp(agentId, { scope, cwd: opts.cwd, env: mergeEnv(opts.env) });
    },
    async diffMcp(agentId, servers, scope, opts = {}) {
      const { ap } = await ensureReady();
      return ap.diffMcp(agentId, servers, { scope, cwd: opts.cwd, env: mergeEnv(opts.env) });
    },
    async applyMcp(agentId, servers, scope, opts = {}) {
      const { ap } = await ensureReady();
      return ap.applyMcp(agentId, servers, { scope, cwd: opts.cwd, env: mergeEnv(opts.env) }, opts.expectedEpoch);
    },
    async removeMcp(agentId, serverId, scope, opts = {}) {
      const { ap } = await ensureReady();
      return ap.removeMcp(agentId, serverId, { scope, cwd: opts.cwd, env: mergeEnv(opts.env) }, opts.expectedEpoch);
    },
    onManifestChange(listener) {
      manifestListeners.add(listener);
      return () => { manifestListeners.delete(listener); };
    },
    onAgentExit(listener) {
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
    onHostStateChange(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    getHostSnapshot: snapshot,
    async dispose() {
      if (disposed) return;
      disposed = true;
      platform = null;
      loader = null;
      await rootCtx.fiber.dispose().catch(() => undefined);
      exitListeners.clear();
      manifestListeners.clear();
      stateListeners.clear();
    },
  };
}
