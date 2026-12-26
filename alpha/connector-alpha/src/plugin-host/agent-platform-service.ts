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
} from "../plugin-sdk/index.js";
import type {
  AgentConfigApplyInput,
  AgentConfigApplyResult,
  AgentConfigDiffResult,
  AgentConfigInspection,
  AgentConfigRestoreResult,
} from "../runtime/agent-config/types.js";

interface RegisteredAgentEntry {
  readonly pluginId: string;
  readonly definition: AgentPluginDefinition;
  readonly normalizedManifest: AgentPluginManifest;
}

interface LiveRuntimeEntry {
  readonly agentId: string;
  readonly handle: AgentHandle;
  readonly unsubExit: () => void;
}

export class AgentPlatformService extends Service {
  static readonly name = "agentPlatform";
  static readonly inject = [] as const;

  private readonly _agents = new Map<string, RegisteredAgentEntry>();
  private readonly _aliases = new Map<string, string>();
  private readonly _live = new Map<string, LiveRuntimeEntry>();
  private readonly _loadingContext = new AsyncLocalStorage<{
    readonly pluginId: string;
    readonly defaultIcon: CompiledAgentMark | null;
  }>();
  private readonly _onStderrListeners = new Set<(agentId: string, line: string) => void>();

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

  registerAgent(definition: AgentPluginDefinition): () => void {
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
      void this.stopAgent(id).catch(() => undefined);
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
    launchCtx: Omit<AgentRuntimeLaunchContext, "agentId" | "onStderr">,
  ): Promise<{ agentId: string; protocolVersion: 1 | 2 | null }> {
    const entry = this._requireEntry(rawId);
    const id = entry.normalizedManifest.id;
    const existing = this._live.get(id);
    if (existing) {
      return { agentId: id, protocolVersion: existing.handle.protocolVersion ?? null };
    }
    const handle = await entry.definition.createRuntime({
      ...launchCtx,
      agentId: id,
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
    const unsubExit = handle.onExit(() => {
      const current = this._live.get(id);
      if (current?.handle === handle) {
        this._live.delete(id);
        current.unsubExit();
      }
    });
    this._live.set(id, { agentId: id, handle, unsubExit });
    return { agentId: id, protocolVersion: handle.protocolVersion ?? null };
  }

  async stopAgent(rawId: string): Promise<void> {
    const id = this.resolveAgentId(rawId);
    const live = this._live.get(id);
    if (!live) return;
    this._live.delete(id);
    live.unsubExit();
    await live.handle.close().catch(() => undefined);
  }

  async stopAllAgents(): Promise<void> {
    const ids = [...this._live.keys()];
    await Promise.all(ids.map((id) => this.stopAgent(id)));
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
