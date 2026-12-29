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
  type AgentAuthCheckContext,
  type AgentAuthCheckResult,
  type AgentBeforeUpdateContext,
  type AgentBeforeUpdateResult,
  type AgentHandle,
  type AgentDefinition,
  type AgentRuntimeService,
  ACTIVATIONS,
  type ActivationResult,
  type AgentPluginManifest,
  type AgentProbeContext,
  type AgentProbeResult,
  type AgentRuntimeLaunchContext,
  type AgentSignOutContext,
  type AgentSignOutResult,
  type AgentUpdateCheckContext,
  type AgentUpdateCheckResult,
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
import { AgentConfigError } from "../runtime/agent-config/types.js";
import { isAgentService, isolateAgentServices, provideAgentServices } from "../plugin-sdk/agent-scope.js";
import { parseCatalogNpmCommand } from "../runtime/agents/managed-npm.js";
import type { AapStdioPluginService } from "../plugins/support/aap-stdio-plugin.js";
import type { AcpRuntimePluginService } from "../plugins/support/acp-runtime-plugin.js";
import type { CustomAgentLaunchSpec, PluginAgentExitedEvent, RuntimeSettingsResult } from "./schemas.js";
import { defaultSettingsResult } from "./schemas.js";

/**
 * Synchronous in-memory mirror of per-agent session hints pushed from Connector Core.
 *
 * Uses allowlist semantics for `shouldAutoTitle` matching `StateDb.canAutoTitleSession`
 * (`SELECT 1 FROM sessions_meta WHERE id = ? AND custom_title IS NULL`), normalizing away
 * any leading `<agentId>:` prefix so composite and native session IDs match consistently.
 */
export class SessionHintsMirror implements RuntimeSessionHintsView {
  private readonly _agentId: string | null;
  private _autoTitleEnabled: boolean;
  private readonly _autoTitleAllowed: Set<string>;
  private readonly _forkParents: Map<string, string>;
  private readonly _resolvedInteractions: Map<string, Set<string>>;

  constructor(snapshot?: RuntimeSessionHintsSnapshot, agentId?: string) {
    this._agentId = agentId?.trim().toLowerCase() || null;
    this._autoTitleEnabled = snapshot?.autoTitleEnabled === true;
    this._autoTitleAllowed = new Set(
      (snapshot?.autoTitleAllowedSessions ?? []).map((sid) => this._normalizeSessionId(sid)),
    );
    this._forkParents = new Map();
    for (const [childId, parentId] of Object.entries(snapshot?.forkParents ?? {})) {
      this._forkParents.set(this._normalizeSessionId(childId), parentId);
    }
    this._resolvedInteractions = new Map();
    for (const [sessionId, ids] of Object.entries(snapshot?.resolvedInteractions ?? {})) {
      this._resolvedInteractions.set(this._normalizeSessionId(sessionId), new Set(ids));
    }
  }

  private _normalizeSessionId(sessionId: string): string {
    const trimmed = sessionId.trim();
    if (this._agentId) {
      const prefix = `${this._agentId}:`;
      if (trimmed.toLowerCase().startsWith(prefix)) {
        return trimmed.slice(prefix.length);
      }
    }
    return trimmed;
  }

  applyPatch(patch: RuntimeSessionHintsPatch): void {
    if (patch.autoTitleEnabled !== undefined) {
      this._autoTitleEnabled = patch.autoTitleEnabled;
    }
    if (patch.autoTitleAllowedSessions !== undefined) {
      this._autoTitleAllowed.clear();
      for (const sid of patch.autoTitleAllowedSessions) {
        this._autoTitleAllowed.add(this._normalizeSessionId(sid));
      }
    }
    for (const sid of patch.addAutoTitleAllowed ?? []) {
      this._autoTitleAllowed.add(this._normalizeSessionId(sid));
    }
    for (const sid of patch.removeAutoTitleAllowed ?? []) {
      this._autoTitleAllowed.delete(this._normalizeSessionId(sid));
    }
    if (patch.forkParentsSet) {
      for (const [childId, parentId] of Object.entries(patch.forkParentsSet)) {
        const key = this._normalizeSessionId(childId);
        if (parentId === null) this._forkParents.delete(key);
        else this._forkParents.set(key, parentId);
      }
    }
    if (patch.resolvedInteractionsAdd) {
      for (const [sessionId, ids] of Object.entries(patch.resolvedInteractionsAdd)) {
        const key = this._normalizeSessionId(sessionId);
        let set = this._resolvedInteractions.get(key);
        if (!set) {
          set = new Set();
          this._resolvedInteractions.set(key, set);
        }
        for (const iid of ids) set.add(iid);
      }
    }
    for (const sessionId of patch.resolvedInteractionsClear ?? []) {
      this._resolvedInteractions.delete(this._normalizeSessionId(sessionId));
    }
  }

  shouldAutoTitle(sessionId: string): boolean {
    return this._autoTitleEnabled && this._autoTitleAllowed.has(this._normalizeSessionId(sessionId));
  }

  getForkParent(sessionId: string): string | undefined {
    return this._forkParents.get(this._normalizeSessionId(sessionId));
  }

  hasInteractionReceipt(sessionId: string, interactionId: string): boolean {
    return this._resolvedInteractions.get(this._normalizeSessionId(sessionId))?.has(interactionId) ?? false;
  }
}

interface RegisteredAgentEntry {
  readonly pluginId: string;
  readonly scope: Context;
  readonly unregister: () => Promise<void>;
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
  readonly supportsRestartCheck?: boolean;
}

const AGENT_ID_STRICT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface AgentPlatformServiceConfig {
  readonly onManifestChange?: (manifest: AgentPluginManifest) => void;
  readonly runtimeEpochBase?: number;
  /** Reserved built-in agent IDs and aliases that third-party plugins may not register. */
  readonly reservedBuiltinIds?: ReadonlySet<string>;
  /** Test-only opt-in matching `PluginLoaderConfig.allowBuiltinOverride`. */
  readonly allowBuiltinOverride?: boolean;
}

export class AgentPlatformService extends Service {
  static readonly name = "agentPlatform";
  static readonly inject = [] as const;

  private readonly _reservedBuiltinIds: ReadonlySet<string>;
  private readonly _allowBuiltinOverride: boolean;
  private readonly _onManifestChange: AgentPlatformServiceConfig["onManifestChange"];
  private readonly _agents = new Map<string, RegisteredAgentEntry>();
  private readonly _aliases = new Map<string, string>();
  private readonly _live = new Map<string, LiveRuntimeEntry>();
  private readonly _starting = new Map<string, Promise<AgentStartResult>>();
  private readonly _stopping = new Map<string, Promise<void>>();
  private _nextRuntimeEpoch: number;
  private readonly _loadingContext = new AsyncLocalStorage<{
    readonly pluginId: string;
    readonly defaultIcon: CompiledAgentMark | null;
  }>();
  private readonly _onStderrListeners = new Set<(agentId: string, line: string) => void>();
  private readonly _onAgentExitListeners = new Set<(event: PluginAgentExitedEvent) => void>();

  constructor(ctx: Context, config: AgentPlatformServiceConfig = {}) {
    super(ctx, "agentPlatform");
    this._nextRuntimeEpoch = config.runtimeEpochBase ?? 0;
    this._onManifestChange = config.onManifestChange;
    const reserved = new Set<string>();
    for (const raw of config.reservedBuiltinIds ?? []) {
      const norm = raw.trim().toLowerCase();
      if (norm) reserved.add(norm);
    }
    this._reservedBuiltinIds = reserved;
    this._allowBuiltinOverride = config.allowBuiltinOverride === true;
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

  registerAgent(definition: AgentDefinition, scope = isolateAgentServices(this.ctx)): () => Promise<void> {
    const rawManifest = definition.manifest;
    const id = rawManifest.id.trim().toLowerCase();
    if (!id || !AGENT_ID_STRICT_PATTERN.test(id)) {
      throw new Error(
        `Invalid agent plugin manifest.id "${rawManifest.id}": must match /^[a-z0-9][a-z0-9._-]{0,63}$/`,
      );
    }

    const ambient = this._loadingContext.getStore();
    const pluginId = ambient?.pluginId ?? "builtin";
    const isBuiltinSource = pluginId === "builtin" || pluginId.startsWith("builtin-");
    if (!isBuiltinSource && !this._allowBuiltinOverride && this._reservedBuiltinIds.has(id)) {
      throw new Error(
        `Third-party plugin "${pluginId}" cannot register reserved built-in agent id "${id}"`,
      );
    }
    if (this._agents.has(id) || this._aliases.has(id)) {
      throw new Error(`Agent "${id}" conflicts with an already registered agent or alias`);
    }

    // Validate all aliases atomically before mutating `_agents` or `_aliases`.
    const validatedAliases: string[] = [];
    const seenAliases = new Set<string>();
    for (const rawAlias of rawManifest.aliases ?? []) {
      const alias = rawAlias.trim().toLowerCase();
      if (!alias || !AGENT_ID_STRICT_PATTERN.test(alias)) {
        throw new Error(
          `Invalid alias "${rawAlias}" for agent "${id}": must match /^[a-z0-9][a-z0-9._-]{0,63}$/`,
        );
      }
      if (alias === id || seenAliases.has(alias)) continue;
      if (!isBuiltinSource && !this._allowBuiltinOverride && this._reservedBuiltinIds.has(alias)) {
        throw new Error(
          `Third-party plugin "${pluginId}" cannot register reserved built-in alias "${alias}"`,
        );
      }
      if (this._agents.has(alias) || this._aliases.has(alias)) {
        throw new Error(
          `Agent alias "${alias}" for "${id}" conflicts with an already registered agent or alias`,
        );
      }
      seenAliases.add(alias);
      validatedAliases.push(alias);
    }

    let compiledIcon: CompiledAgentMark | null = ambient?.defaultIcon ?? null;
    if (rawManifest.icon) {
      compiledIcon = validateAgentMark(rawManifest.icon);
    }

    const services = "probe" in definition && definition.probe
      ? { ...definition, agentRuntime: definition }
      : definition;
    const release = provideAgentServices(scope, services);
    // A child can lose or regain a dependency while the Agent stays registered.
    const projectManifest = (): AgentPluginManifest => {
      const ops = scope.get("ops");
      const auth = scope.get("auth");
      const configDriver = scope.get("configDriver");
      const projectedInstallMethods =
        rawManifest.installMethods ?? ops?.installMethods;
      let projectedNpmPackageSpec = rawManifest.npmPackageSpec;
      if (!projectedNpmPackageSpec && projectedInstallMethods) {
        for (const method of projectedInstallMethods) {
          if (method.id !== "npm") continue;
          const parsed = parseCatalogNpmCommand(method.command);
          if (parsed) {
            projectedNpmPackageSpec = parsed.packageSpec;
            break;
          }
        }
      }
      const projectedLoginArgs = rawManifest.loginArgs ?? auth?.loginArgs;
      const projectedLogoutArgs = rawManifest.logoutArgs ?? auth?.logoutArgs;
      const autoTitleField = rawManifest.settingsSchema?.find((f) => f.key === "auto_title");
      const projectedDefaultAutoTitle =
        rawManifest.defaultAutoTitle !== undefined
          ? rawManifest.defaultAutoTitle
          : typeof autoTitleField?.defaultValue === "boolean"
            ? autoTitleField.defaultValue
            : undefined;

      return {
        ...rawManifest,
        id,
        ...(compiledIcon ? { icon: compiledIcon.mark, iconHash: compiledIcon.hash } : {}),
        ...(projectedInstallMethods ? { installMethods: projectedInstallMethods } : {}),
        ...(projectedNpmPackageSpec ? { npmPackageSpec: projectedNpmPackageSpec } : {}),
        ...(projectedLoginArgs ? { loginArgs: projectedLoginArgs } : {}),
        ...(projectedLogoutArgs ? { logoutArgs: projectedLogoutArgs } : {}),
        ...(projectedDefaultAutoTitle !== undefined
          ? { defaultAutoTitle: projectedDefaultAutoTitle }
          : {}),
        capabilities: {
          ...(rawManifest.capabilities ?? {}),
          supportsInstall:
            rawManifest.capabilities?.supportsInstall ??
            Boolean(projectedInstallMethods?.length),
          supportsUpdate:
            rawManifest.capabilities?.supportsUpdate ??
            Boolean(ops?.checkUpdate),
          supportsLogin:
            rawManifest.capabilities?.supportsLogin ??
            Boolean(projectedLoginArgs?.length),
          supportsLogout:
            rawManifest.capabilities?.supportsLogout ??
            Boolean(auth?.signOut || projectedLogoutArgs?.length),
          supportsConfig:
            rawManifest.capabilities?.supportsConfig ?? Boolean(configDriver),
          supportsModelConfig:
            rawManifest.capabilities?.supportsModelConfig ??
            (configDriver?.supportsModelConfig ??
              (configDriver ? configDriver.supportedFormats.length > 0 : false)),
          supportsMcp: rawManifest.capabilities?.supportsMcp ?? Boolean(scope.get("mcpDriver")),
          supportsUsage: rawManifest.capabilities?.supportsUsage ?? Boolean(scope.get("usage")),
          supportsActions:
            rawManifest.capabilities?.supportsActions ??
            Boolean(scope.get("actions")),
          ...(configDriver
            ? {
                supportedApiFormats: configDriver.supportedFormats,
                ...(configDriver.defaultFormat !== undefined
                  ? { defaultApiFormat: configDriver.defaultFormat }
                  : {}),
                ...(configDriver.supportsMultiModel !== undefined
                  ? { supportsMultiModel: configDriver.supportsMultiModel }
                  : {}),
                ...(configDriver.requiresModel !== undefined
                  ? { requiresModel: configDriver.requiresModel }
                  : {}),
                ...(configDriver.ccSwitchAppType !== undefined
                  ? { ccSwitchAppType: configDriver.ccSwitchAppType }
                  : {}),
                ...(configDriver.ccSwitchCompatible !== undefined
                  ? { ccSwitchCompatible: configDriver.ccSwitchCompatible }
                  : {}),
              }
            : {}),
        },
      };
    };

    let removing: Promise<void> | undefined;
    const unregister = (): Promise<void> => {
      if (removing) return removing;
      if (this._agents.get(id) !== entry) return Promise.resolve();
      this._agents.delete(id);
      unwatch();
      for (const alias of validatedAliases) this._aliases.delete(alias);
      return removing = this.stopAgent(id).finally(release);
    };
    const entry: RegisteredAgentEntry = { pluginId, scope, get normalizedManifest() { return projectManifest(); }, unregister };
    // Cordis filters this event by the service's isolation realm. Only read ready bindings:
    // the event value can still point at a component which is being withdrawn.
    let queued = false;
    const unwatch = scope[Context.services].on("service", (name) => {
      if (!isAgentService(name) || this._agents.get(id) !== entry) return;
      if (name === "agentRuntime") {
        if (!scope.get(name)) {
          const live = this._live.get(id);
          if (live || this._starting.has(id)) void this.stopAgent(id);
          if (live) this._emitExit(id, live.runtimeEpoch, "Agent runtime service withdrawn");
        }
        return;
      }
      if (!this._onManifestChange || queued || name === "lifecycle") return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (this._agents.get(id) === entry && scope.fiber.isReady) this._onManifestChange?.(entry.normalizedManifest);
      });
    });
    this._agents.set(id, entry);
    for (const alias of validatedAliases) this._aliases.set(alias, id);

    // A raw Cordis plugin may throw after registering its first Agent, before returning cleanup.
    scope.effect(() => unregister);
    return unregister;
  }

  async unregisterPluginAgents(pluginId: string): Promise<void> {
    const owned = [...this._agents.values()].filter((entry) => entry.pluginId === pluginId);
    await Promise.all(owned.map((entry) => entry.unregister()));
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

  private _requireEntry(rawId: string, expectedEpoch?: number | null): RegisteredAgentEntry {
    const id = this.resolveAgentId(rawId);
    const entry = this._agents.get(id);
    if (!entry) {
      throw new AapError("not_found", `Unknown plugin agent "${rawId}"`);
    }
    // undefined is an unpinned legacy call. null explicitly targets a stopped agent.
    if (expectedEpoch !== undefined && (this._live.get(id)?.runtimeEpoch ?? null) !== expectedEpoch) {
      throw new AapError("cancelled", "Agent changed before write. Retry the update.", { retryable: true });
    }
    return entry;
  }

  private _requireRuntime(entry: RegisteredAgentEntry): AgentRuntimeService {
    const runtime = entry.scope.get("agentRuntime");
    if (!runtime) throw new AapError("not_found", "Agent runtime dependency unavailable", { retryable: true });
    return runtime;
  }

  async probeAgent(rawId: string, ctx: AgentProbeContext): Promise<AgentProbeResult> {
    const entry = this._requireEntry(rawId);
    return this._requireRuntime(entry).probe(ctx);
  }

  async resolveStartupTimeoutMs(
    rawId: string,
    defaultMs: number,
    ctx: { env: NodeJS.ProcessEnv; args?: readonly string[] },
  ): Promise<number> {
    const entry = this._requireEntry(rawId);
    const lifecycle = entry.scope.get("lifecycle");
    if (!lifecycle?.resolveStartupTimeoutMs) return defaultMs;
    return lifecycle.resolveStartupTimeoutMs(defaultMs, ctx);
  }

  async checkAuthStatus(rawId: string, ctx: AgentAuthCheckContext): Promise<AgentAuthCheckResult> {
    const entry = this._requireEntry(rawId);
    const auth = entry.scope.get("auth");
    if (!auth?.checkStatus) {
      return {
        authenticated: false,
        status: "unknown",
        account: null,
        authMethod: null,
        canSignIn: Boolean(entry.normalizedManifest.capabilities?.supportsLogin),
        canSignOut: Boolean(entry.normalizedManifest.capabilities?.supportsLogout),
        detail: null,
      };
    }
    const res = await auth.checkStatus(ctx);
    return {
      ...res,
      status: res.status ?? (res.authenticated ? "authenticated" : "unauthenticated"),
      canSignIn: res.canSignIn ?? Boolean(entry.normalizedManifest.capabilities?.supportsLogin),
      canSignOut: res.canSignOut ?? Boolean(entry.normalizedManifest.capabilities?.supportsLogout),
    };
  }

  async signOutAgent(
    rawId: string,
    ctx: Omit<AgentSignOutContext, "liveHandler">,
    expectedEpoch?: number | null,
  ): Promise<AgentSignOutResult> {
    const entry = this._requireEntry(rawId, expectedEpoch);
    const id = entry.normalizedManifest.id;
    const auth = entry.scope.get("auth");
    if (!auth?.signOut) {
      throw new AapError("unsupported_capability", `Agent "${id}" does not support sign-out`);
    }
    const liveHandler = this._live.get(id)?.handle.handler ?? null;
    try {
      const result = await auth.signOut({ ...ctx, liveHandler });
      if (result?.ok !== true) return { ok: false };
      return result;
    } catch (error) {
      if (error instanceof AapError && ["unsupported_capability", "not_found"].includes(error.code)) {
        throw new AapError(error.code, "Sign-out unavailable", {
          details: { reason: error.code === "not_found" ? "program_not_found" : "sign_out_unsupported" },
        });
      }
      throw new AapError("internal", "Agent sign-out failed");
    }
  }

  async finishAgentOperation(
    rawId: string, operation: "sign-in" | "install" | "update",
    platform: AgentBeforeUpdateContext["platform"], ok: boolean, expectedEpoch: number | null,
  ): Promise<ActivationResult> {
    const entry = this._requireEntry(rawId, expectedEpoch);
    const live = this._live.get(entry.normalizedManifest.id);
    try {
      const activation = operation === "sign-in"
        ? live && await entry.scope.get("auth")?.afterSignIn?.(live.handle)
        : await entry.scope.get("ops")?.[operation === "install" ? "afterInstall" : "afterUpdate"]?.({ platform, ok });
      if (activation === undefined) return {};
      if (!ACTIVATIONS.includes(activation)) throw new Error();
      return { activation };
    } catch {
      throw new AapError("internal", "Agent completion hook failed");
    }
  }

  async checkAgentUpdate(
    rawId: string,
    ctx: AgentUpdateCheckContext,
  ): Promise<AgentUpdateCheckResult> {
    const entry = this._requireEntry(rawId);
    const ops = entry.scope.get("ops");
    if (!ops?.checkUpdate) {
      return {
        supported: false,
        status: "unsupported",
        currentVersion: ctx.currentVersion ?? null,
        latestVersion: null,
        updateAvailable: false,
        canUpdate: false,
        updateMethod: null,
        updateCommand: null,
        checkedAt: null,
        detail: null,
      };
    }
    return ops.checkUpdate(ctx);
  }

  async prepareAgentUpdate(
    rawId: string,
    ctx: AgentBeforeUpdateContext,
  ): Promise<AgentBeforeUpdateResult> {
    const entry = this._requireEntry(rawId);
    const ops = entry.scope.get("ops");
    if (!ops?.beforeUpdate) {
      return {
        stopRunning: ctx.platform === "windows",
        preCommands: [],
        fallbackManagers: [],
      };
    }
    const res = await ops.beforeUpdate(ctx);
    return {
      stopRunning: res?.stopRunning ?? ctx.platform === "windows",
      preCommands: res?.preCommands ?? [],
      ...(res?.settleMs !== undefined ? { settleMs: res.settleMs } : {}),
      fallbackManagers: res?.fallbackManagers ?? [],
      ...(res?.detail !== undefined ? { detail: res.detail } : {}),
    };
  }

  private _emitExit(agentId: string, runtimeEpoch: number, reason: string) {
    const event = { agentId, runtimeEpoch, reason: reason || "agent runtime exited" };
    for (const cb of this._onAgentExitListeners) {
      try { cb(event); } catch { /* isolate listener errors */ }
    }
  }

  async startAgent(
    rawId: string,
    launchCtx: Omit<AgentRuntimeLaunchContext, "agentId" | "onStderr" | "sessionHints"> & {
      readonly sessionHints?: RuntimeSessionHintsSnapshot;
      readonly customLaunch?: CustomAgentLaunchSpec;
    },
  ): Promise<AgentStartResult> {
    const resolvedId = this.resolveAgentId(rawId);
    const entry = this._agents.get(resolvedId);
    const customLaunch = launchCtx.customLaunch;
    if (!entry && !customLaunch) {
      throw new AapError("not_found", `Unknown plugin agent "${rawId}"`);
    }
    const id = entry ? entry.normalizedManifest.id : rawId.trim();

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
          supportsRestartCheck: typeof existing.handle.canRestart === "function",
        };
      }

      if (entry && this._agents.get(id) !== entry) {
        throw new AapError("cancelled", `Plugin agent "${id}" was unloaded before start completed`);
      }

      const hintsMirror = new SessionHintsMirror(launchCtx.sessionHints, id);
      const runtimeEpoch = ++this._nextRuntimeEpoch;
      const { sessionHints: _snap, customLaunch: _custom, ...restLaunch } = launchCtx;
      const fullLaunchCtx: AgentRuntimeLaunchContext = {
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
      };

      let handle: AgentHandle;
      if (entry) {
        handle = await this._requireRuntime(entry).createRuntime(fullLaunchCtx);
      } else if (customLaunch!.protocol === "acp") {
        const acpRuntime = (this.ctx as Context & { acpRuntime?: AcpRuntimePluginService }).acpRuntime;
        if (!acpRuntime) {
          throw new AapError("internal", `acpRuntime support service is not available for custom agent "${id}"`);
        }
        handle = await acpRuntime.launch(
          {
            ...fullLaunchCtx,
            command: customLaunch!.command,
            args: customLaunch!.args ?? fullLaunchCtx.args,
          },
          { programs: [customLaunch!.command] },
        );
      } else {
        const aapStdioRuntime = (
          this.ctx as Context & { aapStdioRuntime?: AapStdioPluginService }
        ).aapStdioRuntime;
        if (!aapStdioRuntime) {
          throw new AapError(
            "internal",
            `aapStdioRuntime support service is not available for custom agent "${id}"`,
          );
        }
        handle = await aapStdioRuntime.launch(
          {
            ...fullLaunchCtx,
            command: customLaunch!.command,
            args: customLaunch!.args ?? fullLaunchCtx.args,
          },
          { command: customLaunch!.command },
        );
      }

      // If the plugin was unregistered or a stop arrived while createRuntime() was awaiting, tear down immediately.
      if ((entry && this._agents.get(id) !== entry) || this._stopping.has(id)) {
        await handle.close().catch(() => undefined);
        throw new AapError("cancelled", `Plugin agent "${id}" was stopped during startup`);
      }

      let liveRegistered = false;
      let syncExitReason: string | null = null;
      const onExit = (reason: string) => {
        if (!liveRegistered) {
          if (syncExitReason === null) {
            syncExitReason = reason || "agent runtime exited";
          }
          return;
        }
        const current = this._live.get(id);
        if (current?.runtimeEpoch === runtimeEpoch) {
          this._live.delete(id);
          current.unsubExit();
          this._emitExit(id, runtimeEpoch, reason);
        }
      };
      let unsubExit: () => void;
      try {
        unsubExit = handle.onExit(onExit);
        if (typeof unsubExit !== "function") throw new Error("AgentHandle.onExit must return a disposer");
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }

      if (syncExitReason !== null) {
        // Third-party/native plugin fired onExit synchronously during registration:
        // do not leak a dead handle into `_live`, and still notify Connector Core.
        unsubExit();
        this._emitExit(id, runtimeEpoch, syncExitReason);
      } else {
        liveRegistered = true;
        this._live.set(id, { agentId: id, runtimeEpoch, handle, hintsMirror, unsubExit });
      }
      return {
        agentId: id,
        protocolVersion: handle.protocolVersion ?? null,
        runtimeEpoch,
        supportsRestartCheck: typeof handle.canRestart === "function",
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
      readonly expectedEpoch?: number;
      readonly settings?: Readonly<Record<string, unknown>>;
      readonly hintsPatch?: RuntimeSessionHintsPatch;
    },
  ): Promise<RuntimeSettingsResult> {
    const resolvedId = this.resolveAgentId(rawId);
    const entry = this._agents.get(resolvedId);
    const id = entry ? entry.normalizedManifest.id : rawId.trim();
    const live = this._live.get(id);
    if (!live) {
      throw new AapError("not_found", `Plugin agent "${id}" is not running`, { retryable: true });
    }
    if (update.expectedEpoch !== undefined && live.runtimeEpoch !== update.expectedEpoch) {
      throw new AapError("cancelled", "Agent runtime changed before update", { retryable: true });
    }
    if (update.hintsPatch) {
      live.hintsMirror.applyPatch(update.hintsPatch);
    }
    if (update.settings !== undefined && entry) {
      const lifecycle = entry.scope.get("lifecycle");
      if (lifecycle?.onSettingsChanged) {
        let res;
        try {
          res = await lifecycle.onSettingsChanged(live.handle, update.settings);
        } catch {
          // A plugin error can include the complete settings patch, including write-only secrets.
          throw new AapError("internal", "Plugin settings update failed", { retryable: true });
        }
        if (this._live.get(id) !== live) {
          throw new AapError("cancelled", `Plugin agent "${id}" changed during update`);
        }
        if (typeof res === "string") {
          if (!ACTIVATIONS.includes(res)) throw new AapError("internal", "Invalid settings activation");
          return { activation: res, restartRequired: res === "restart" };
        }
        if (res && "ok" in res && res.ok === false) {
          throw new AapError("internal", "Plugin rejected settings update");
        }
        if (res && "activationByKey" in res) {
          const keys = Object.keys(update.settings);
          const byKey = res.activationByKey;
          if (!byKey || keys.some(key => !Object.hasOwn(byKey, key) || !ACTIVATIONS.includes(byKey[key]!))) {
            throw new AapError("internal", "Missing or invalid per-setting activation");
          }
          return {
            activationByKey: Object.fromEntries(keys.map(key => [key, byKey[key]!])),
            restartRequired: keys.some(key => byKey[key] === "restart"),
          };
        }
        if (typeof res?.restartRequired === "boolean") return { restartRequired: res.restartRequired };
      }
      // API v1 hooks returning void previously meant no restart for fields without activation.
      return defaultSettingsResult(entry.normalizedManifest.settingsSchema ?? [], update.settings, !!lifecycle?.onSettingsChanged);
    }
    return { restartRequired: false };
  }

  async canRestartAgent(rawId: string, runtimeEpoch: number): Promise<boolean> {
    const id = this.resolveAgentId(rawId);
    const live = this._live.get(id);
    if (live?.runtimeEpoch !== runtimeEpoch || !live.handle.canRestart) return false;
    try {
      return await live.handle.canRestart() === true && this._live.get(id) === live;
    } catch {
      return false;
    }
  }

  async stopAgent(rawId: string, options?: { expectedEpoch?: number }): Promise<void> {
    const id = this.resolveAgentId(rawId);
    const expectedEpoch = options?.expectedEpoch;

    if (expectedEpoch !== undefined) {
      // CAS path: never mark `_stopping` (which would cancel a newer in-flight start) until we have
      // verified that the live runtime actually matches `expectedEpoch`.
      const existingStop = this._stopping.get(id);
      if (existingStop) {
        await existingStop;
      }
      const inflightStart = this._starting.get(id);
      if (inflightStart) {
        await inflightStart.catch(() => undefined);
      }
      const live = this._live.get(id);
      if (!live || live.runtimeEpoch !== expectedEpoch) {
        return;
      }
      const casStop = (async () => {
        const current = this._live.get(id);
        if (!current || current.runtimeEpoch !== expectedEpoch) return;
        this._live.delete(id);
        current.unsubExit();
        await current.handle.close().catch(() => undefined);
      })();
      this._stopping.set(id, casStop);
      try {
        await casStop;
      } finally {
        if (this._stopping.get(id) === casStop) {
          this._stopping.delete(id);
        }
      }
      return;
    }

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
    const actions = entry.scope.get("actions");
    if (!actions?.getStatus) return null;
    return actions.getStatus(ctx);
  }

  async invokeAction(
    rawId: string,
    actionId: string,
    input: Readonly<Record<string, unknown>>,
    ctx: { env: NodeJS.ProcessEnv; settings: Readonly<Record<string, unknown>>; signal?: AbortSignal },
    expectedEpoch?: number | null,
  ): Promise<PluginActionResult> {
    const entry = this._requireEntry(rawId, expectedEpoch);
    const actions = entry.scope.get("actions");
    if (!actions) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" does not expose actions`);
    }
    return actions.invoke(actionId, input, ctx);
  }

  async readUsage(
    rawId: string,
    ctx: { env: NodeJS.ProcessEnv; program?: string | null; refresh?: boolean },
  ): Promise<AgentUsageSnapshot> {
    const entry = this._requireEntry(rawId);
    const usage = entry.scope.get("usage");
    if (!usage) {
      return { available: false };
    }
    return usage.readUsage(ctx);
  }

  /** Do not propagate arbitrary driver exceptions (URLs, keys, file contents) across the Worker boundary. */
  private async runConfigDriver<T>(entry: RegisteredAgentEntry, run: () => Promise<T>): Promise<T> {
    const id = entry.normalizedManifest.id;
    const live = this._live.get(id);
    let result: T;
    try {
      result = await run();
    } catch (error) {
      if (error instanceof AgentConfigError) {
        const code = error.code === "profile_not_found" ? "not_found"
          : error.code === "io_error" ? "internal" : "invalid_argument";
        throw new AapError(code, "Agent configuration failed", { details: { reason: error.code } });
      }
      throw new AapError("internal", "Plugin configuration failed");
    }
    if (this._agents.get(id) !== entry || this._live.get(id) !== live) {
      throw new AapError("cancelled", "Agent changed during configuration. Retry the update.", { retryable: true });
    }
    return result;
  }

  async inspectConfig(rawId: string, env: NodeJS.ProcessEnv): Promise<AgentConfigInspection> {
    const entry = this._requireEntry(rawId);
    const configDriver = entry.scope.get("configDriver");
    if (!configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return this.runConfigDriver(entry, () => configDriver.inspect({ env }));
  }

  async diffConfig(
    rawId: string,
    input: AgentConfigApplyInput,
    env: NodeJS.ProcessEnv,
  ): Promise<AgentConfigDiffResult> {
    const entry = this._requireEntry(rawId);
    const configDriver = entry.scope.get("configDriver");
    if (!configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return this.runConfigDriver(entry, () => configDriver.diff(input, { env }));
  }

  async applyConfig(
    rawId: string,
    input: AgentConfigApplyInput,
    env: NodeJS.ProcessEnv,
    expectedEpoch?: number | null,
  ): Promise<AgentConfigApplyResult & ActivationResult> {
    const entry = this._requireEntry(rawId, expectedEpoch);
    const configDriver = entry.scope.get("configDriver");
    if (!configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return this.runConfigDriver(entry, () => configDriver.apply(input, { env }));
  }

  async restoreConfig(rawId: string, env: NodeJS.ProcessEnv, expectedEpoch?: number | null): Promise<AgentConfigRestoreResult & ActivationResult> {
    const entry = this._requireEntry(rawId, expectedEpoch);
    const configDriver = entry.scope.get("configDriver");
    if (!configDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no configDriver`);
    }
    return this.runConfigDriver(entry, () => configDriver.restore({ env }));
  }

  async listMcp(
    rawId: string,
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ): Promise<readonly McpServerConfigEntry[]> {
    const entry = this._requireEntry(rawId);
    const mcpDriver = entry.scope.get("mcpDriver");
    if (!mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return mcpDriver.list(ctx);
  }

  async diffMcp(
    rawId: string,
    servers: readonly McpServerConfigEntry[],
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ): Promise<readonly McpConfigDiffEntry[]> {
    const entry = this._requireEntry(rawId);
    const mcpDriver = entry.scope.get("mcpDriver");
    if (!mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return this.runConfigDriver(entry, () => mcpDriver.diff(servers, ctx));
  }

  async applyMcp(
    rawId: string,
    servers: readonly McpServerConfigEntry[],
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
    expectedEpoch?: number | null,
  ): Promise<{ ok: boolean; changed: number } & ActivationResult> {
    const entry = this._requireEntry(rawId, expectedEpoch);
    const mcpDriver = entry.scope.get("mcpDriver");
    if (!mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return this.runConfigDriver(entry, () => mcpDriver.apply(servers, ctx));
  }

  async removeMcp(
    rawId: string,
    serverId: string,
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
    expectedEpoch?: number | null,
  ): Promise<{ ok: boolean } & ActivationResult> {
    const entry = this._requireEntry(rawId, expectedEpoch);
    const mcpDriver = entry.scope.get("mcpDriver");
    if (!mcpDriver) {
      throw new AapError("not_found", `Agent "${entry.normalizedManifest.id}" has no mcpDriver`);
    }
    return this.runConfigDriver(entry, () => mcpDriver.remove(serverId, ctx));
  }
}

declare module "cordis" {
  interface Context {
    agentPlatform: AgentPlatformService;
  }
}
