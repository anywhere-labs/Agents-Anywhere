/**
 * `AgentPlatformService` (`"agentPlatform"`): Cordis v4 service running INSIDE the isolated
 * Agent Plugin Host process.
 *
 * Both pre-installed built-in plugins and third-party user plugins inject `agentPlatform`
 * and call `ctx.agentPlatform.registerAgent(definition)` to expose their capabilities.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { Context, Service, type Disposable } from "cordis";
import { AapError, type AapHandler } from "@anywhere-labs/aap";

import {
  validateAgentMark,
  type AgentHandle,
  type AgentPluginDefinition,
  type AgentPluginManifest,
  type AgentProbeContext,
  type AgentProbeResult,
  type AgentRuntimeLaunchContext,
  type AgentUsageSnapshot,
  type CompiledAgentMark,
  type McpConfigDiffEntry,
  type McpScopeKind,
  type McpServerConfigEntry,
  type PluginActionResult,
  type PluginAddonStatus,
  type RuntimeSessionHintsPatch,
  type RuntimeSessionHintsSnapshot,
  type RuntimeSessionHintsView,
} from "../plugin-sdk/index.js";
import type {
  AgentConfigApplyInput,
  AgentConfigApplyResult,
  AgentConfigDiffResult,
  AgentConfigInspection,
  AgentConfigRestoreResult,
} from "../runtime/agent-config/types.js";
import type { PluginAgentExitedEvent } from "./protocol.js";

/** Synchronous in-memory mirror of per-agent session hints pushed from Connector Core. */
export class SessionHintsMirror implements RuntimeSessionHintsView {
  private _autoTitleEnabled: boolean;
  private readonly _autoTitleDisabled: Set<string>;
  private readonly _forkParents: Map<string, string>;
  private readonly _resolvedInteractions: Map<string, Set<string>>;

  constructor(snapshot?: RuntimeSessionHintsSnapshot) {
    this._autoTitleEnabled = snapshot?.autoTitleEnabled === true;
    this._autoTitleDisabled = new Set(snapshot?.autoTitleDisabledSessions ?? []);
    this._forkParents = new Map(Object.entries(snapshot?.forkParents ?? {}));
    this._resolvedInteractions = new Map();
    for (const [sessionId, ids] of Object.entries(snapshot?.resolvedInteractions ?? {})) {
      this._resolvedInteractions.set(sessionId, new Set(ids));
    }
  }

  applyPatch(patch: RuntimeSessionHintsPatch): void {
    if (patch.autoTitleEnabled !== undefined) {
      this._autoTitleEnabled = patch.autoTitleEnabled;
    }
    if (patch.autoTitleDisabledSessions !== undefined) {
      this._autoTitleDisabled.clear();
      for (const sid of patch.autoTitleDisabledSessions) {
        this._autoTitleDisabled.add(sid);
      }
    }
    for (const sid of patch.autoTitleDisabledAdd ?? []) {
      this._autoTitleDisabled.add(sid);
    }
    for (const sid of patch.autoTitleDisabledRemove ?? []) {
      this._autoTitleDisabled.delete(sid);
    }
    if (patch.forkParentsSet) {
      for (const [childId, parentId] of Object.entries(patch.forkParentsSet)) {
        if (parentId === null) this._forkParents.delete(childId);
        else this._forkParents.set(childId, parentId);
      }
    }
    if (patch.resolvedInteractionsAdd) {
      for (const [sessionId, ids] of Object.entries(patch.resolvedInteractionsAdd)) {
        let set = this._resolvedInteractions.get(sessionId);
        if (!set) {
          set = new Set();
          this._resolvedInteractions.set(sessionId, set);
        }
        for (const iid of ids) set.add(iid);
      }
    }
    for (const sessionId of patch.resolvedInteractionsClear ?? []) {
      this._resolvedInteractions.delete(sessionId);
    }
  }

  shouldAutoTitle(sessionId: string): boolean {
    return this._autoTitleEnabled && !this._autoTitleDisabled.has(sessionId);
  }

  getForkParent(sessionId: string): string | undefined {
    return this._forkParents.get(sessionId);
  }

  hasInteractionReceipt(sessionId: string, interactionId: string): boolean {
    return this._resolvedInteractions.get(sessionId)?.has(interactionId) ?? false;
  }
}

interface RegisteredAgentEntry {
  readonly pluginId: string;
  readonly definition: AgentPluginDefinition;
  readonly normalizedManifest: AgentPluginManifest;
}

interface LiveRuntimeEntry {
  readonly agentId: string;
  readonly runtimeEpoch: number;
  readonly handle: AgentHandle;
  readonly hintsMirror: SessionHintsMirror;
  readonly unsubExit: () => void;
}

export interface AgentStartResult {
  readonly agentId: string;
  readonly protocolVersion: 1 | 2 | null;
  readonly runtimeEpoch: number;
}

export class AgentPlatformService extends Service {
  static readonly name = "agentPlatform";
  static readonly inject = [] as const;

  private readonly _agents = new Map<string, RegisteredAgentEntry>();
  private readonly _aliases = new Map<string, string>();
  private readonly _live = new Map<string, LiveRuntimeEntry>();
  private readonly _starting = new Map<string, Promise<AgentStartResult>>();
  private readonly _stopping = new Map<string, Promise<void>>();
  private _nextRuntimeEpoch = 0;
  private readonly _loadingContext = new AsyncLocalStorage<{
    readonly pluginId: string;
    readonly defaultIcon: CompiledAgentMark | null;
  }>();
  private readonly _onStderrListeners = new Set<(agentId: string, line: string) => void>();
  private readonly _onAgentExitListeners = new Set<(event: PluginAgentExitedEvent) => void>();

  constructor(ctx: Context) {
    super(ctx, "agentPlatform");
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      await this.stopAllAgents();
      this._agents.clear();
      this._aliases.clear();
    };
  }

  /** Async-context-safe helper used by `PluginLoaderService` while mounting a plugin Fiber. */
  withLoadingContext<T>(
    pluginId: string,
    defaultIcon: CompiledAgentMark | null,
    fn: () => T,
  ): T {
    return this._loadingContext.run({ pluginId, defaultIcon }, fn);
  }

  onStderr(listener: (agentId: string, line: string) => void): () => void {
    this._onStderrListeners.add(listener);
    return () => {
      this._onStderrListeners.delete(listener);
    };
  }

  onAgentExit(listener: (event: PluginAgentExitedEvent) => void): () => void {
    this._onAgentExitListeners.add(listener);
    return () => {
      this._onAgentExitListeners.delete(listener);
    };
  }

  registerAgent(definition: AgentPluginDefinition): () => Promise<void> {
    const rawManifest = definition.manifest;
    const id = rawManifest.id.trim().toLowerCase();
    if (!id) {
      throw new Error("Agent plugin manifest.id must be non-empty");
    }
    if (this._agents.has(id)) {
      throw new Error(`Agent "${id}" is already registered`);
    }

    const ambient = this._loadingContext.getStore();
    let compiledIcon: CompiledAgentMark | null = ambient?.defaultIcon ?? null;
    if (rawManifest.icon) {
      compiledIcon = validateAgentMark(rawManifest.icon);
    }

    const normalizedManifest: AgentPluginManifest = {
      ...rawManifest,
      id,
      ...(compiledIcon ? { icon: compiledIcon.mark, iconHash: compiledIcon.hash } : {}),
      capabilities: {
        ...(rawManifest.capabilities ?? {}),
        supportsInstall:
          rawManifest.capabilities?.supportsInstall ??
          Boolean(definition.ops?.install || (definition.ops?.installMethods?.length ?? 0) > 0),
        supportsUpdate:
          rawManifest.capabilities?.supportsUpdate ??
          Boolean(definition.ops?.update || definition.ops?.checkUpdate),
        supportsLogin:
          rawManifest.capabilities?.supportsLogin ??
          Boolean(definition.auth?.loginArgs?.length),
        supportsLogout:
          rawManifest.capabilities?.supportsLogout ??
          Boolean(definition.auth?.signOut || definition.auth?.logoutArgs?.length),
        supportsConfig:
          rawManifest.capabilities?.supportsConfig ?? Boolean(definition.configDriver),
        supportsMcp: rawManifest.capabilities?.supportsMcp ?? Boolean(definition.mcpDriver),
        supportsUsage: rawManifest.capabilities?.supportsUsage ?? Boolean(definition.usage),
        ...(definition.configDriver
          ? { supportedApiFormats: definition.configDriver.supportedFormats }
          : {}),
      },
    };

    const pluginId = ambient?.pluginId ?? "builtin";
    const entry: RegisteredAgentEntry = {
      pluginId,
      definition,
      normalizedManifest,
    };
    this._agents.set(id, entry);

    const registeredAliases: string[] = [];
    for (const rawAlias of rawManifest.aliases ?? []) {
      const alias = rawAlias.trim().toLowerCase();
      if (alias && alias !== id && !this._aliases.has(alias)) {
        this._aliases.set(alias, id);
        registeredAliases.push(alias);
      }
    }

    return () => {
      if (this._agents.get(id) === entry) {
        this._agents.delete(id);
      }
      for (const alias of registeredAliases) {
        if (this._aliases.get(alias) === id) {
          this._aliases.delete(alias);
        }
      }
      return this.stopAgent(id).catch(() => undefined);
    };
  }

  resolveAgentId(rawId: string): string {
    const key = rawId.trim().toLowerCase();
    if (this._agents.has(key)) return key;
    return this._aliases.get(key) ?? key;
  }

  listCatalog(): AgentPluginManifest[] {
    return [...this._agents.values()].map((e) => e.normalizedManifest);
  }

  hasAgent(agentId: string): boolean {
    return this._agents.has(this.resolveAgentId(agentId));
  }

  isAgentRunning(agentId: string): boolean {
    return this._live.has(this.resolveAgentId(agentId));
  }

  private _requireEntry(rawId: string): RegisteredAgentEntry {
    const id = this.resolveAgentId(rawId);
    const entry = this._agents.get(id);
    if (!entry) {
      throw new AapError("not_found", `Unknown plugin agent "${rawId}"`);
    }
    return entry;
  }

  async probeAgent(rawId: string, ctx: AgentProbeContext): Promise<AgentProbeResult> {
    const entry = this._requireEntry(rawId);
    return entry.definition.probe(ctx);
  }

  async startAgent(
    rawId: string,
    launchCtx: Omit<AgentRuntimeLaunchContext, "agentId" | "onStderr" | "sessionHints"> & {
      readonly sessionHints?: RuntimeSessionHintsSnapshot;
    },
  ): Promise<AgentStartResult> {
    const entry = this._requireEntry(rawId);
    const id = entry.normalizedManifest.id;

    const inflightStart = this._starting.get(id);
    if (inflightStart) {
      return inflightStart;
    }

    const startPromise = (async (): Promise<AgentStartResult> => {
      // Wait for any in-flight stop for the same agentId to finish cleanly before starting anew.
      while (this._stopping.has(id)) {
        await this._stopping.get(id)?.catch(() => undefined);
      }

      const existing = this._live.get(id);
      if (existing) {
        return {
          agentId: id,
          protocolVersion: existing.handle.protocolVersion ?? null,
          runtimeEpoch: existing.runtimeEpoch,
        };
      }

      if (this._agents.get(id) !== entry) {
        throw new AapError("cancelled", `Plugin agent "${id}" was unloaded before start completed`);
      }

      const hintsMirror = new SessionHintsMirror(launchCtx.sessionHints);
      const runtimeEpoch = ++this._nextRuntimeEpoch;
      const { sessionHints: _snap, ...restLaunch } = launchCtx;
      const handle = await entry.definition.createRuntime({
        ...restLaunch,
        agentId: id,
        sessionHints: hintsMirror,
        onStderr: (line) => {
          for (const cb of this._onStderrListeners) {
            try {
              cb(id, line);
            } catch {
              // isolate
            }
          }
        },
      });

      // If the plugin was unregistered or a stop arrived while createRuntime() was awaiting, tear down immediately.
      if (this._agents.get(id) !== entry || this._stopping.has(id)) {
        await handle.close().catch(() => undefined);
        throw new AapError("cancelled", `Plugin agent "${id}" was stopped during startup`);
      }

      const unsubExit = handle.onExit((reason) => {
        const current = this._live.get(id);
        if (current?.handle === handle) {
          this._live.delete(id);
          current.unsubExit();
          const ev: PluginAgentExitedEvent = {
            agentId: id,
            runtimeEpoch,
            reason: reason || "agent runtime exited",
          };
          for (const cb of this._onAgentExitListeners) {
            try {
              cb(ev);
            } catch {
              // isolate listener errors
            }
          }
        }
      });
      this._live.set(id, { agentId: id, runtimeEpoch, handle, hintsMirror, unsubExit });
      return {
        agentId: id,
        protocolVersion: handle.protocolVersion ?? null,
        runtimeEpoch,
      };
    })();

    this._starting.set(id, startPromise);
    try {
      return await startPromise;
    } finally {
      if (this._starting.get(id) === startPromise) {
        this._starting.delete(id);
      }
    }
  }

  async updateAgentRuntime(
    rawId: string,
    update: {
      readonly settings?: Readonly<Record<string, unknown>>;
      readonly hintsPatch?: RuntimeSessionHintsPatch;
    },
  ): Promise<{ restartRequired: boolean }> {
    const entry = this._requireEntry(rawId);
    const id = entry.normalizedManifest.id;
    const live = this._live.get(id);
    if (!live) {
      throw new AapError("not_found", `Plugin agent "${id}" is not running`, { retryable: true });
    }
    if (update.hintsPatch) {
      live.hintsMirror.applyPatch(update.hintsPatch);
    }
    let restartRequired = false;
    if (update.settings !== undefined) {
      if (entry.definition.lifecycle?.onSettingsChanged) {
        const res = await entry.definition.lifecycle.onSettingsChanged(live.handle, update.settings);
        restartRequired = Boolean(res?.restartRequired);
      } else {
        const schema = entry.normalizedManifest.settingsSchema ?? [];
        restartRequired = schema.some(
          (field) =>
            field.restartRequired === true &&
            Object.prototype.hasOwnProperty.call(update.settings!, field.key),
        );
      }
    }
    return { restartRequired };
  }

  async stopAgent(rawId: string): Promise<void> {
    const id = this.resolveAgentId(rawId);
    const existingStop = this._stopping.get(id);
    if (existingStop) {
      return existingStop;
    }

    const inflightStart = this._starting.get(id);
    const stopPromise = (async () => {
      if (inflightStart) {
        await inflightStart.catch(() => undefined);
      }
      const live = this._live.get(id);
      if (!live) return;
      this._live.delete(id);
      live.unsubExit();
      await live.handle.close().catch(() => undefined);
    })();

    this._stopping.set(id, stopPromise);
    try {
      await stopPromise;
    } finally {
      if (this._stopping.get(id) === stopPromise) {
        this._stopping.delete(id);
      }
    }
  }

  async waitForPendingStops(): Promise<void> {
    if (this._stopping.size === 0) return;
    await Promise.all([...this._stopping.values()].map((p) => p.catch(() => undefined)));
  }

  async stopAgentsForPlugin(pluginId: string): Promise<void> {
    const ids: string[] = [];
    for (const [id, entry] of this._agents.entries()) {
      if (entry.pluginId === pluginId) ids.push(id);
    }
    await Promise.all(ids.map((id) => this.stopAgent(id)));
    await this.waitForPendingStops();
  }

  async stopAllAgents(): Promise<void> {
    const ids = new Set<string>([...this._live.keys(), ...this._starting.keys()]);
    await Promise.all([...ids].map((id) => this.stopAgent(id)));
    await this.waitForPendingStops();
  }

  getLiveHandler(rawId: string): AapHandler {
    const id = this.resolveAgentId(rawId);
    const live = this._live.get(id);
    if (!live) {
      throw new AapError("not_found", `Plugin agent "${id}" is not running`, { retryable: true });
    }
    return live.handle.handler;
  }

  async getAddonStatus(
    rawId: string,
    ctx: { env: NodeJS.ProcessEnv; settings: Readonly<Record<string, unknown>> },
  ): Promise<PluginAddonStatus | null> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.actions?.getStatus) return null;
    return entry.definition.actions.getStatus(ctx);
  }

  async invokeAction(
    rawId: string,
    actionId: string,
    input: Readonly<Record<string, unknown>>,
    ctx: { env: NodeJS.ProcessEnv; settings: Readonly<Record<string, unknown>>; signal?: AbortSignal },
  ): Promise<PluginActionResult> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.actions) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" does not expose actions`);
    }
    return entry.definition.actions.invoke(actionId, input, ctx);
  }

  async readUsage(
    rawId: string,
    ctx: { env: NodeJS.ProcessEnv; program?: string | null; refresh?: boolean },
  ): Promise<AgentUsageSnapshot> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.usage) {
      return { available: false };
    }
    return entry.definition.usage.readUsage(ctx);
  }

  async inspectConfig(rawId: string, env: NodeJS.ProcessEnv): Promise<AgentConfigInspection> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return entry.definition.configDriver.inspect({ env });
  }

  async diffConfig(
    rawId: string,
    input: AgentConfigApplyInput,
    env: NodeJS.ProcessEnv,
  ): Promise<AgentConfigDiffResult> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return entry.definition.configDriver.diff(input, { env });
  }

  async applyConfig(
    rawId: string,
    input: AgentConfigApplyInput,
    env: NodeJS.ProcessEnv,
  ): Promise<AgentConfigApplyResult> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return entry.definition.configDriver.apply(input, { env });
  }

  async restoreConfig(rawId: string, env: NodeJS.ProcessEnv): Promise<AgentConfigRestoreResult> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return entry.definition.configDriver.restore({ env });
  }

  async listMcp(
    rawId: string,
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ): Promise<readonly McpServerConfigEntry[]> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return entry.definition.mcpDriver.list(ctx);
  }

  async diffMcp(
    rawId: string,
    servers: readonly McpServerConfigEntry[],
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ): Promise<readonly McpConfigDiffEntry[]> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return entry.definition.mcpDriver.diff(servers, ctx);
  }

  async applyMcp(
    rawId: string,
    servers: readonly McpServerConfigEntry[],
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ): Promise<{ ok: boolean; changed: number }> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return entry.definition.mcpDriver.apply(servers, ctx);
  }

  async removeMcp(
    rawId: string,
    serverId: string,
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ): Promise<{ ok: boolean }> {
    const entry = this._requireEntry(rawId);
    if (!entry.definition.mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return entry.definition.mcpDriver.remove(serverId, ctx);
  }
}

declare module "cordis" {
  interface Context {
    agentPlatform: AgentPlatformService;
  }
}
