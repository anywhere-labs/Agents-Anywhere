/**
 * Canonical TypeScript Cordis Plugin SDK for Agents Anywhere (`@anywhere-labs/plugin-sdk`).
 *
 * Built-in pre-installed Agent plugins and user-installed third-party plugins implement
 * the exact same contract, manifest schema, and Cordis registration API.
 */

import type { Context } from "cordis";
import { isolateAgentServices } from "./agent-scope.js";
import type { AapHandler, AgentDescriptor } from "@anywhere-labs/aap";

import type {
  AgentConfigApplyInput,
  AgentConfigApplyResult,
  AgentConfigDiffResult,
  AgentConfigInspection,
  AgentConfigRestoreResult,
  ProviderApiFormat,
} from "../runtime/agent-config/types.js";
import type { AgentInstallMethod, AgentPlatform, AgentProtocol } from "../runtime/agents/agent-catalog.js";
import type { AgentUpdateMethodKind, EmbeddedCodexApp } from "../runtime/agents/agent-updater.js";
import type { AgentHandle, InitialAgentCatalog } from "../runtime/agents/drivers/types.js";

export const PLUGIN_SDK_API_VERSION = 1 as const;

export type LocalizedString =
  | string
  | {
      readonly default: string;
      readonly i18n?: Readonly<Record<string, string>>;
    };

/**
 * Monochrome template vector glyph (100% XSS-free, rendered in `currentColor` across
 * Web `<svg>`, iOS `SVGPathParser`, Android Compose `PathParser`, and ArkUI `Path2D`).
 */
export type AgentMarkShape =
  | string
  | {
      readonly d: string;
      readonly evenOdd?: true;
      readonly stroke?: number;
      readonly opacity?: number;
    };

export interface AgentMark {
  readonly viewBox: string;
  readonly shapes: readonly AgentMarkShape[];
}

export interface CompiledAgentMark {
  readonly mark: AgentMark;
  readonly hash: string;
  readonly bytes: number;
}

export interface PluginSettingOption {
  readonly value: string;
  readonly label: LocalizedString;
}

export interface PluginSettingField {
  readonly key: string;
  readonly type: "boolean" | "select" | "text" | "secret";
  readonly label: LocalizedString;
  readonly description?: LocalizedString;
  readonly defaultValue?: string | boolean | null;
  readonly options?: readonly PluginSettingOption[];
  readonly confirmPrompt?: LocalizedString;
  readonly restartRequired?: boolean;
  /** Default when the hook supplies no result. Explicit runtime results take precedence. */
  readonly activation?: Activation;
  readonly platforms?: readonly AgentPlatform[];
}

export interface PluginActionDescriptor {
  readonly id: string;
  readonly label: LocalizedString;
  readonly description?: LocalizedString;
  readonly destructive?: boolean;
  readonly confirmPrompt?: LocalizedString;
  readonly platforms?: readonly AgentPlatform[];
}

export interface PluginStatusRow {
  readonly key: string;
  readonly label: LocalizedString;
  readonly value: LocalizedString;
  readonly tone?: "neutral" | "ok" | "warn" | "error";
}

export interface PluginAddonStatus {
  readonly summary?: LocalizedString;
  readonly rows: readonly PluginStatusRow[];
  readonly actions?: readonly PluginActionDescriptor[];
  /** Optional raw integration status payload forwarded transparently to legacy desktop RPCs. */
  readonly raw?: Record<string, unknown>;
}

export interface PluginActionResult {
  readonly ok: boolean;
  readonly message?: LocalizedString;
  readonly status?: PluginAddonStatus;
  readonly restartRequired?: boolean;
  readonly data?: Record<string, unknown>;
}

export interface AgentPluginCapabilities {
  readonly supportsArgs?: boolean;
  readonly supportsLogin?: boolean;
  readonly supportsLogout?: boolean;
  readonly supportsInstall?: boolean;
  readonly supportsUpdate?: boolean;
  readonly supportsConfig?: boolean;
  readonly supportsModelConfig?: boolean;
  readonly supportsMcp?: boolean;
  readonly supportsUsage?: boolean;
  readonly supportsActions?: boolean;
  readonly supportedApiFormats?: readonly ProviderApiFormat[];
  readonly defaultApiFormat?: ProviderApiFormat | null;
  readonly supportsMultiModel?: boolean;
  readonly requiresModel?: boolean;
  readonly ccSwitchAppType?: string | null;
  readonly ccSwitchCompatible?: boolean;
}

export interface PluginSkillTarget {
  readonly id: string;
  readonly label: string;
  readonly dir: string;
  readonly detectDir?: string;
}

export interface AgentPluginLifecycleHints {
  readonly probeDependsOn?: readonly ("command" | "args" | "env" | "settings")[];
  readonly reprobeOnLaunchMiss?: boolean;
  readonly autoReconnect?: { readonly backoffMs: readonly number[] };
}

export interface AgentPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly website?: string;
  readonly protocol: AgentProtocol;
  readonly platforms: readonly AgentPlatform[];
  readonly aliases?: readonly string[];
  readonly icon?: AgentMark;
  readonly iconHash?: string;
  readonly programs?: readonly string[];
  readonly serverPrograms?: readonly string[];
  readonly folders?: readonly string[];
  readonly baseArgs?: readonly string[];
  readonly adapter?: string;
  readonly programEnv?: string;
  readonly acpPreferredVersion?: 1 | 2;
  readonly installUrl?: string;
  readonly installMethods?: readonly AgentInstallMethod[];
  readonly npmPackageSpec?: string;
  readonly loginArgs?: readonly string[];
  readonly logoutArgs?: readonly string[];
  readonly defaultAutoTitle?: boolean;
  readonly scratchDirs?: readonly string[];
  readonly skillDirs?: readonly string[];
  readonly skillTargets?: readonly PluginSkillTarget[];
  readonly capabilities?: AgentPluginCapabilities;
  readonly lifecycleHints?: AgentPluginLifecycleHints;
  readonly settingsSchema?: readonly PluginSettingField[];
  readonly actions?: readonly PluginActionDescriptor[];
}

export interface AgentProbeContext {
  readonly platform: AgentPlatform;
  readonly env: NodeJS.ProcessEnv;
  readonly customCommand?: string | null;
  readonly args?: readonly string[];
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface AgentProbeResult {
  readonly installed: boolean;
  readonly program?: string | null;
  readonly version?: string | null;
  readonly detail?: string | null;
}

export type AgentLaunchMode = "interactive" | "background_reconnect";

/**
 * Generic read-only session hint snapshot pushed from Core when starting a runtime.
 * `autoTitleAllowedSessions` uses allowlist semantics matching `StateDb.canAutoTitleSession`
 * (only sessions explicitly tracked without a custom title may be auto-titled).
 */
export interface RuntimeSessionHintsSnapshot {
  readonly autoTitleEnabled?: boolean;
  readonly autoTitleAllowedSessions?: readonly string[];
  readonly forkParents?: Readonly<Record<string, string>>;
  readonly resolvedInteractions?: Readonly<Record<string, readonly string[]>>;
}

/** Incremental patch applied to a live runtime's in-memory session hints mirror. */
export interface RuntimeSessionHintsPatch {
  readonly autoTitleEnabled?: boolean;
  readonly autoTitleAllowedSessions?: readonly string[];
  readonly addAutoTitleAllowed?: readonly string[];
  readonly removeAutoTitleAllowed?: readonly string[];
  readonly forkParentsSet?: Readonly<Record<string, string | null>>;
  readonly resolvedInteractionsAdd?: Readonly<Record<string, readonly string[]>>;
  readonly resolvedInteractionsClear?: readonly string[];
}

/** Pure synchronous read-only view exposed to Agent adapters (matching `vendor/aap` sync callbacks). */
export interface RuntimeSessionHintsView {
  shouldAutoTitle(sessionId: string): boolean;
  getForkParent(sessionId: string): string | undefined;
  hasInteractionReceipt(sessionId: string, interactionId: string): boolean;
}

export interface AgentRuntimeLaunchContext {
  readonly agentId: string;
  readonly title: string;
  readonly defaultCwd: string;
  readonly command?: string | null;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly launchMode?: AgentLaunchMode;
  readonly initialCatalog?: InitialAgentCatalog;
  readonly sessionHints?: RuntimeSessionHintsView;
  readonly onStderr: (line: string) => void;
  readonly signal?: AbortSignal;
}

export interface AgentUpdateCheckContext {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: AgentPlatform;
  readonly program?: string | null;
  readonly currentVersion?: string | null;
  readonly availableMethods?: readonly {
    readonly id: AgentInstallMethod["id"];
    readonly command: string;
    readonly available: boolean;
  }[];
  readonly externalNpmAvailable?: boolean;
  /** When true, resolve the local update plan & install origin without hitting remote registries. */
  readonly planOnly?: boolean;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface AgentUpdateCheckResult {
  readonly supported?: boolean;
  readonly status?: "unsupported" | "up_to_date" | "update_available" | "error";
  readonly currentVersion?: string | null;
  readonly latestVersion?: string | null;
  readonly updateAvailable: boolean;
  readonly canUpdate?: boolean;
  readonly updateMethod?: AgentUpdateMethodKind | null;
  readonly updateCommand?: string | null;
  readonly updateManagedBy?: EmbeddedCodexApp | null;
  readonly stagedBinary?: {
    readonly targetPath: string;
    readonly binaryName: string;
    readonly commandTemplate?: string;
  } | null;
  readonly managedNpm?: { readonly packageSpec: string; readonly extraFlags: readonly string[] } | null;
  readonly managerPath?: string | null;
  readonly managerBinDir?: string | null;
  readonly checkedAt?: string | null;
  readonly detail?: string | null;
}

export interface AgentBeforeUpdateContext {
  readonly platform: AgentPlatform;
  readonly env?: NodeJS.ProcessEnv;
  readonly program?: string | null;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly execute?: boolean;
  readonly signal?: AbortSignal;
}

export interface AgentBeforeUpdateResult {
  readonly stopRunning?: boolean;
  readonly preCommands?: readonly string[];
  readonly settleMs?: number;
  readonly fallbackManagers?: readonly ("npm" | "pnpm" | "bun" | "yarn")[];
  readonly detail?: string | null;
}

export interface AgentOpsFacet {
  readonly installMethods?: readonly AgentInstallMethod[];
  /** @deprecated The host executes installMethods and then calls afterInstall. */
  readonly install?: (
    methodId: AgentInstallMethod["id"] | undefined,
    ctx: { env: NodeJS.ProcessEnv; platform: AgentPlatform; signal?: AbortSignal; onOutput?: (chunk: string) => void },
  ) => Promise<{ ok: boolean; output: string; error?: string }>;
  readonly checkUpdate?: (ctx: AgentUpdateCheckContext) => Promise<AgentUpdateCheckResult>;
  /** @deprecated Supply a plan via checkUpdate. The host runs it between beforeUpdate and afterUpdate. */
  readonly update?: (ctx: {
    env: NodeJS.ProcessEnv;
    platform: AgentPlatform;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  }) => Promise<{ ok: boolean; output: string; error?: string }>;
  readonly beforeUpdate?: (ctx: AgentBeforeUpdateContext) => Promise<AgentBeforeUpdateResult | void>;
  readonly afterUpdate?: (ctx: { platform: AgentPlatform; ok: boolean }) => Promise<Activation | void>;
  readonly afterInstall?: (ctx: { platform: AgentPlatform; ok: boolean }) => Promise<Activation | void>;
}

export interface AgentAuthCheckContext {
  readonly env: NodeJS.ProcessEnv;
  readonly installed?: boolean;
  readonly program?: string | null;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly activeProvider?: { readonly name: string; readonly hasKey: boolean; readonly official: boolean } | null;
  readonly runtimeDescriptor?: AgentDescriptor;
  readonly cachedUsage?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface AgentAuthCheckResult {
  readonly authenticated: boolean;
  readonly status?: "authenticated" | "unauthenticated" | "unknown";
  readonly account?: string | null;
  readonly authMethod?: string | null;
  readonly canSignIn?: boolean;
  readonly canSignOut?: boolean;
  readonly detail?: string | null;
}

export interface AgentSignOutContext {
  readonly env: NodeJS.ProcessEnv;
  readonly program?: string | null;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly liveHandler?: AapHandler | null;
  readonly signal?: AbortSignal;
}

export interface AgentSignOutResult extends ActivationResult {
  readonly ok: boolean;
  readonly detail?: string | null;
}

export interface AgentAuthFacet {
  /** Called only after AAP reports authentication, never for a pending or terminal flow. */
  readonly afterSignIn?: (handle: AgentHandle) => Promise<Activation | void>;
  readonly loginArgs?: readonly string[];
  readonly logoutArgs?: readonly string[];
  readonly checkStatus?: (ctx: AgentAuthCheckContext) => Promise<AgentAuthCheckResult>;
  readonly signOut?: (ctx: AgentSignOutContext) => Promise<AgentSignOutResult>;
}

/** Set by the service that observed the change. Absence means a legacy result. */
export const ACTIVATIONS = ["unchanged", "applied", "next-session", "restart"] as const;
export type Activation = (typeof ACTIVATIONS)[number];
export interface ActivationResult {
  readonly activation?: Activation;
}

export interface AgentConfigFacet {
  readonly supportedFormats: readonly ProviderApiFormat[];
  readonly supportsModelConfig?: boolean;
  readonly defaultFormat?: ProviderApiFormat | null;
  readonly supportsMultiModel?: boolean;
  readonly requiresModel?: boolean;
  readonly ccSwitchAppType?: string | null;
  readonly ccSwitchCompatible?: boolean;
  readonly inspect: (ctx: { env: NodeJS.ProcessEnv }) => Promise<AgentConfigInspection>;
  readonly diff: (input: AgentConfigApplyInput, ctx: { env: NodeJS.ProcessEnv }) => Promise<AgentConfigDiffResult>;
  readonly apply: (input: AgentConfigApplyInput, ctx: { env: NodeJS.ProcessEnv }) => Promise<AgentConfigApplyResult & ActivationResult>;
  readonly restore: (ctx: { env: NodeJS.ProcessEnv }) => Promise<AgentConfigRestoreResult & ActivationResult>;
}

export type McpTransportKind = "stdio" | "http" | "sse";
export type McpScopeKind = "user" | "project";

export interface McpServerConfigEntry {
  readonly id: string;
  readonly transport: McpTransportKind;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly enabled: boolean;
}

export interface McpConfigDiffEntry {
  readonly serverId: string;
  readonly action: "add" | "update" | "remove" | "unchanged";
  readonly detail?: string;
}

/** Reserved management facet so every Agent plugin can plug directly into global MCP server sync. */
export interface AgentMcpFacet {
  readonly supportedTransports: readonly McpTransportKind[];
  readonly supportedScopes: readonly McpScopeKind[];
  readonly list: (ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string }) => Promise<readonly McpServerConfigEntry[]>;
  readonly diff: (
    servers: readonly McpServerConfigEntry[],
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ) => Promise<readonly McpConfigDiffEntry[]>;
  readonly apply: (
    servers: readonly McpServerConfigEntry[],
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ) => Promise<{ ok: boolean; changed: number } & ActivationResult>;
  readonly remove: (
    serverId: string,
    ctx: { env: NodeJS.ProcessEnv; scope: McpScopeKind; cwd?: string },
  ) => Promise<{ ok: boolean } & ActivationResult>;
}

export interface AgentUsageSnapshot {
  readonly available: boolean;
  readonly plan?: string | null;
  readonly summary?: string | null;
  readonly windows?: readonly {
    readonly label: string;
    readonly usedPercent?: number | null;
    readonly resetsAt?: string | null;
  }[];
  readonly raw?: Record<string, unknown>;
}

export interface AgentUsageFacet {
  readonly readUsage: (ctx: {
    env: NodeJS.ProcessEnv;
    program?: string | null;
    refresh?: boolean;
  }) => Promise<AgentUsageSnapshot>;
}

export interface AgentActionsFacet {
  readonly getStatus?: (ctx: {
    env: NodeJS.ProcessEnv;
    settings: Readonly<Record<string, unknown>>;
  }) => Promise<PluginAddonStatus>;
  readonly invoke: (
    actionId: string,
    input: Readonly<Record<string, unknown>>,
    ctx: { env: NodeJS.ProcessEnv; settings: Readonly<Record<string, unknown>>; signal?: AbortSignal },
  ) => Promise<PluginActionResult>;
}

export interface AgentReconnectPolicy {
  readonly enabled: boolean;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxAttempts?: number;
}

export interface AgentLifecycleFacet {
  readonly reconnectPolicy?: AgentReconnectPolicy;
  readonly resolveStartupTimeoutMs?: (
    defaultMs: number,
    ctx: { env: NodeJS.ProcessEnv; args?: readonly string[] },
  ) => Promise<number> | number;
  /**
   * Receives only changed keys. null deletes the override. Return one activation
   * for a uniform patch or an entry for each key when effects differ.
   */
  readonly onSettingsChanged?: (
    handle: AgentHandle,
    patch: Readonly<Record<string, unknown>>,
  ) => Promise<Activation | { activationByKey: Readonly<Record<string, Activation>> } | { restartRequired?: boolean } | void>;
}

export interface AgentRuntimeService {
  probe(ctx: AgentProbeContext): Promise<AgentProbeResult>;
  createRuntime(ctx: AgentRuntimeLaunchContext): Promise<AgentHandle>;
}

export interface AcpProbeSpec {
  readonly programs: readonly string[];
  readonly serverPrograms?: readonly string[];
  readonly folders?: readonly string[];
}

export interface AcpLaunchOptions extends AcpProbeSpec {
  readonly defaultArgs?: readonly string[];
  readonly adapter?: string;
  readonly programEnv?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly acpPreferredVersion?: 1 | 2;
}

/** Shared adapter provided by the host to plugins injecting "acpRuntime". */
export interface AcpRuntime {
  create(options: AcpLaunchOptions): AgentRuntimeService;
  probe(spec: AcpProbeSpec, ctx: AgentProbeContext): Promise<AgentProbeResult>;
  launch(ctx: AgentRuntimeLaunchContext, options: AcpLaunchOptions): Promise<AgentHandle>;
}

/** Bound in a separate Cordis realm per Agent. Only the runtime is required. */
export interface AgentServices {
  readonly agentRuntime: AgentRuntimeService;
  readonly ops?: AgentOpsFacet;
  readonly auth?: AgentAuthFacet;
  readonly configDriver?: AgentConfigFacet;
  readonly mcpDriver?: AgentMcpFacet;
  readonly usage?: AgentUsageFacet;
  readonly actions?: AgentActionsFacet;
  readonly lifecycle?: AgentLifecycleFacet;
}

export interface AgentServiceDefinition extends AgentServices {
  readonly manifest: AgentPluginManifest;
}

/** API v1 flat definition. The host binds the original object as its runtime, preserving this. */
export interface AgentPluginDefinition extends AgentRuntimeService, Omit<AgentServices, "agentRuntime"> {
  readonly manifest: AgentPluginManifest;
}

/** With ctx.use() the runtime is provided by a child component before registration. */
export interface ComposedAgentDefinition extends Omit<AgentServiceDefinition, "agentRuntime"> {
  readonly agentRuntime?: never;
  readonly probe?: never;
  readonly createRuntime?: never;
}

export type AgentDefinition = AgentServiceDefinition | AgentPluginDefinition | ComposedAgentDefinition;

declare module "cordis" {
  // Like other Cordis services, direct property access requires inject. get() also handles absence.
  interface Context extends Required<AgentServices> {}
}

/** Package-level manifest read from `package.json#agentsAnywhere` or `aa-plugin.json`. */
export interface PluginPackageManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly apiVersion: number;
  readonly entry: string;
  readonly description?: string;
  readonly icon?: string;
  readonly capabilities?: readonly string[];
}

export interface AgentPlatformRegistrar {
  registerAgent(definition: AgentDefinition, scope?: Context): () => void | Promise<void>;
}

/** Install required components with await ctx.use(...). Optional components may wait for inject. */
export type AgentPluginContext<Dependency extends string = never> = {
  get<K extends keyof AgentServices>(name: K): AgentServices[K] | undefined;
  readonly agentPlatform: AgentPlatformRegistrar;
} & Context & ("acpRuntime" extends Dependency ? { readonly acpRuntime: AcpRuntime } : {});

/**
 * Ergonomic factory for defining a standard Cordis Agent Plugin.
 * Both pre-installed built-in plugins and third-party user plugins use this exact helper.
 */
export function defineAgentPlugin<TConfig = void, Dependency extends string = string>(
  pluginName: string,
  factory: (ctx: AgentPluginContext<Dependency>, config: TConfig) => AgentDefinition | Promise<AgentDefinition>,
  extraInject: readonly Dependency[] = [],
) {
  return {
    name: pluginName,
    inject: ["agentPlatform", ...extraInject] as const,
    async apply(ctx: Context, config: TConfig) {
      const scope = isolateAgentServices(ctx) as AgentPluginContext<Dependency>;
      const definition = await factory(scope, config);
      return scope.agentPlatform.registerAgent(definition, scope);
    },
  };
}

export type {
  AapHandler, AgentHandle, InitialAgentCatalog, AgentConfigApplyInput, AgentConfigApplyResult,
  AgentConfigDiffResult, AgentConfigInspection, AgentConfigRestoreResult,
};
