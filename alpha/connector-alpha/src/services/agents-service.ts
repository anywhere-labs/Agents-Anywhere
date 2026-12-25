/**
 * `aa.v3.Agents` MeshCall service: manages agent discovery/inventory, custom agent CRUD,
 * enable/disable/restart, installs/updates, OAuth sign-in/out, native `AgentConfigEngine`
 * profile binding, and subscription usage queries.
 *
 * Invariants:
 * - Client-only surface: `mcp` and `control_plane` callers are always rejected via `assertAllowed`.
 * - Secret boundary: `env` values never leave the device (`env_keys` names only on the wire).
 * - Detached installs: install/update jobs run detached from `ctx.signal` so closing/refreshing
 *   the UI never aborts an active install; concurrent usage/update fetches deduplicate via
 *   monotonic generation counters (`inflightUsage` / `inflightUpdates`).
 *
 * Gotchas:
 * - Changing any `@query`/`@mutates`/`@stream` Zod schema requires `corepack yarn contracts:generate`
 *   and cross-client contract sync; new response fields must remain optional for older clients.
 * - Windows updates need file-lock settle/retry handling (`windowsUpdateSettleMs`); per-agent proxy
 *   precedence is `agentConfig.proxy ?? customAgent.proxy ?? DEFAULT_PROXY_CONFIG`.
 */
import { execFile, spawn } from "node:child_process";
import path from "node:path";

import { MeshCallError, mutates, query, service, stream, z, type RpcContext } from "meshcall";
import { AapError } from "@anywhere-labs/aap";

import { defaultResolveCaller, mcpForbiddenError, type CallerIdentity } from "../common/caller.js";
import { inheritedEnv } from "../common/child-env.js";
import { resolveSpawnCommand } from "../common/executable.js";
import {
  DEFAULT_PROXY_CONFIG,
  applyAgentProxyEnv,
  compactEnv,
  createProxyFetch,
  detectSystemProxy,
  proxyConfigToWire,
  validateProxyConfigInput,
  type DetectedSystemProxy,
  type ProxyConfig,
} from "../common/network-proxy.js";
import { resolveScratchDir } from "../common/paths.js";
import { ProxySettingsInputSchema, ProxySettingsSchema } from "../common/proxy-schemas.js";
import type { CacheDb } from "../storage/cache-db.js";
import type {
  AgyAppDataDir,
  AgyTransport,
  AppliedBindingSummary,
  ProviderBindingRecord,
  StateDb,
} from "../storage/state-db.js";
import {
  installAgySidecarPlugin,
  probeAgyNativeStatus,
} from "../runtime/agents/agy-native-manager.js";
import {
  classifyAgentInstallErrorCode,
  classifyRuntimeErrorCode,
  type TelemetrySink,
} from "../runtime/telemetry/telemetry-reporter.js";
import {
  AGENT_ID_PATTERN,
  agentCanSignOut,
  agentSupportsArgs,
  baseArgsForAgent,
  clearBadExecutableCache,
  findCatalogAgent,
  findProgram,
  installMethods,
  probeAgentVersion,
  verifyInstalledAgentBinary,
  type AgentInstallMethod,
  type AgentLaunchSpec,
  type AgentPlatform,
  type AgentScanEntry,
  type CatalogAgent,
} from "../runtime/agents/agent-catalog.js";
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
  wrapWindowsPowerShellCommand,
  type AgentUpdateInfo,
  type CheckAgentUpdateOptions,
} from "../runtime/agents/agent-updater.js";
import {
  readAgentAuthStatus,
  runAgentSignOut,
  type ActiveAgentProviderHint,
  type AgentAuthStatus,
  type ReadAgentAuthStatusOptions,
  type RunAgentSignOutOptions,
} from "../runtime/agents/agent-auth.js";
import {
  managedToolsCatalogFolders,
  parseCatalogNpmCommand,
  runManagedNpmInstall,
  type ManagedNpmInstallResult,
  type RunManagedNpmInstallOptions,
} from "../runtime/agents/managed-npm.js";
import {
  CcSwitchError,
  PROVIDER_API_FORMATS,
  REASONING_EFFORTS,
  ccSwitchAppOf,
  providerCapabilitiesForApp,
  type CcSwitchApp,
  type CcSwitchProvider,
  type CcSwitchStore,
  type ProviderApiFormat,
  type ProviderModelSpec,
  type ReasoningEffort,
} from "../runtime/agents/cc-switch.js";
import { isValidApiFormat, isValidReasoningEffort } from "../runtime/agents/provider-formats.js";
import type { MultiAgentAapHub } from "../runtime/agents/multi-agent-aap-hub.js";
import type { answerOnFork } from "../runtime/agents/side-question-fork.js";
import { readSubscriptionUsage, usageAgentOf, type SubscriptionUsage, type UsageAgent } from "../runtime/agents/subscription-usage.js";
import {
  AGENT_CONFIG_MODES,
  AgentConfigEngine,
  AgentConfigError,
  getAgentConfigDriver,
  MODEL_VENDOR_IDS,
  type AgentConfigApplyInput,
  type AgentModelSpec,
  type ModelVendorId,
  type ProfileEndpointInput,
} from "../runtime/agent-config/index.js";
import type { SideQuestionRunner } from "../runtime/agents/side-question.js";
import { SIDE_QUESTION_MAX_CHARS, SideQuestionAsker, SideQuestionResponseSchema } from "./side-question-asker.js";

// ── Schemas ──────────────────────────────────────────────────────────────────────────────────────────────────────

const AgentProtocolSchema = z.enum(["acp", "aap"]);
const AgentStatusSchema = z.enum(["disabled", "starting", "running", "error"]);
const AgyAppDataDirSchema = z.enum(["antigravity-cli", "antigravity"]);
const AgyTransportSchema = z.enum(["acp", "native"]);

export const AgyNativeStatusSchema = z
  .object({
    transport: AgyTransportSchema,
    plugin_state: z.enum(["installed", "outdated", "disabled", "not_installed", "agy_missing", "error"]),
    plugin_version: z.string().nullable(),
    expected_plugin_version: z.string(),
    desktop_running: z.boolean(),
    sidecar_connected: z.boolean(),
    node_available: z.boolean(),
    language_server_available: z.boolean(),
    detail: z.string().nullable(),
  })
  .meta({ id: "AgyNativeStatus" });

export const CodexBridgeServiceStateSchema = z.enum([
  "not_installed",
  "installed",
  "outdated",
  "stopped",
  "error",
]);

export const CodexDesktopBridgeStatusSchema = z
  .object({
    enabled: z.boolean(),
    bridge_available: z.boolean(),
    bridge_running: z.boolean(),
    config_patched: z.boolean(),
    config_path: z.string(),
    has_backup: z.boolean(),
    stale_backup: z.boolean(),
    last_error: z.string().nullable(),
    /** Persistent background service state (optional for backward compatibility with older clients). */
    service_state: CodexBridgeServiceStateSchema.optional(),
    service_version: z.string().nullable().optional(),
    expected_service_version: z.string().optional(),
    host_connected: z.boolean().optional(),
    adapter_attached: z.boolean().optional(),
    service_dir: z.string().optional(),
  })
  .meta({ id: "CodexDesktopBridgeStatus" });

export const AgentDesktopIntegrationStatusSchema = z
  .object({
    agent_id: z.string(),
    antigravity: AgyNativeStatusSchema.nullable().optional(),
    codex: CodexDesktopBridgeStatusSchema.nullable().optional(),
  })
  .meta({ id: "AgentDesktopIntegrationStatus" });

export const InstallAgySidecarResultSchema = z
  .object({
    outcome: z.enum(["installed", "updated", "current", "disabled"]),
    status: AgyNativeStatusSchema,
  })
  .meta({ id: "InstallAgySidecarResult" });

export const InstallCodexBridgeResultSchema = z
  .object({
    outcome: z.enum(["installed", "updated", "started", "current"]),
    status: CodexDesktopBridgeStatusSchema,
  })
  .meta({ id: "InstallCodexBridgeResult" });

export const UninstallCodexBridgeResultSchema = z
  .object({
    uninstalled: z.boolean(),
    config_restored: z.boolean(),
    status: CodexDesktopBridgeStatusSchema,
  })
  .meta({ id: "UninstallCodexBridgeResult" });

export const RestoreCodexDesktopConfigResultSchema = z
  .object({
    restored: z.boolean(),
    status: CodexDesktopBridgeStatusSchema,
  })
  .meta({ id: "RestoreCodexDesktopConfigResult" });

export const AgentSettingsSchema = z
  .object({
    agent_id: z.string(),
    kind: z.enum(["builtin", "custom"]),
    name: z.string(),
    protocol: AgentProtocolSchema,
    enabled: z.boolean(),
    /** Builtin agents: the override (`null`: the catalog's own command). Custom agents: the command. */
    command: z.string().nullable(),
    /** Builtin agents: extra CLI arguments appended after `base_args` (`null`: none). Custom agents: full args. */
    args: z.array(z.string()).nullable(),
    /** Builtin agents: whether extra CLI launch arguments are supported (`false` for Claude Code SDK). */
    supports_args: z.boolean(),
    /** Read-only base arguments automatically passed for builtin agents (`[]` for custom agents and Claude). */
    base_args: z.array(z.string()),
    /** Names only: the values never leave the device. */
    env_keys: z.array(z.string()),
    /** Effective temporary conversation subdirectories (resolved absolute paths on this device). */
    scratch_dirs: z.array(z.string()),
    /** Built-in catalog default temporary conversation subdirectories (`[]` for custom agents). */
    default_scratch_dirs: z.array(z.string()),
    /** Antigravity only: app data directory for newly created conversations (`null` for other agents). */
    agy_app_data_dir: AgyAppDataDirSchema.nullable(),
    /** Antigravity only: transport mode (`"acp"` default vs `"native"` Connect RPC). Omitted on other agents. */
    agy_transport: AgyTransportSchema.optional(),
    /** Codex only: opt-in bundled Go `codex-bridge` desktop integration. Omitted on other agents. */
    codex_desktop_bridge: z.boolean().optional(),
    /** Omitted if this agent has no configurable first-turn title generator. */
    auto_title: z.boolean().optional(),
    /** Per-agent outbound proxy configuration (`system` | `direct` | `custom`, isolated from service proxy). */
    proxy: ProxySettingsSchema.optional(),
    updated_at: z.string().nullable(),
  })
  .meta({ id: "AgentSettings" });

export const AgentInstallMethodSchema = z
  .object({
    id: z.enum(["script", "npm", "brew", "winget", "uv"]),
    command: z.string(),
    needs: z.string().nullable(),
    /** True when the required installer program (`needs`) is available on this device. */
    available: z.boolean(),
  })
  .meta({ id: "AgentInstallMethod" });

export const AgentInstallJobStageSchema = z.enum([
  "preparing",
  "probing_registry",
  "bootstrapping_runtime",
  "downloading",
  "installing",
  "verifying",
  "succeeded",
  "failed",
]);

export type AgentInstallJobStage = z.infer<typeof AgentInstallJobStageSchema>;

export const AgentInstallJobSchema = z
  .object({
    method: z.string(),
    state: z.enum(["running", "succeeded", "failed"]),
    /** Current installation phase (optional for backward compatibility with older connectors). */
    stage: AgentInstallJobStageSchema.optional(),
    /** 0..100 when determinate; `null` or omitted when indeterminate. */
    progress: z.number().int().min(0).max(100).nullable().optional(),
    /** Optional contextual source label such as the chosen npm registry host. */
    detail: z.string().nullable().optional(),
    started_at: z.string(),
    ended_at: z.string().nullable().optional(),
    exit_code: z.number().int().nullable().optional(),
    error: z.string().nullable().optional(),
    /** Tail of live installer output streamed while running and retained on finish. */
    output: z.string().optional(),
  })
  .meta({ id: "AgentInstallJob" });

export type AgentInstallJobInfo = z.infer<typeof AgentInstallJobSchema>;

export const AgentInfoSchema = z
  .object({
    agent_id: z.string(),
    name: z.string(),
    kind: z.enum(["builtin", "custom"]),
    protocol: AgentProtocolSchema,
    enabled: z.boolean(),
    status: AgentStatusSchema,
    sleeping: z.boolean(),
    restart_required: z.boolean(),
    last_error: z.string().nullable(),
    protocol_version: z.number().int().nullable(),
    started_at: z.string().nullable(),
    provider_id: z.string().nullable(),
    session_count: z.number().int().nonnegative(),
    installed: z.boolean(),
    program: z.string().nullable(),
    /** Required launcher missing on PATH even though the agent binary itself is installed (e.g. `npx`). */
    missing: z.string().nullable(),
    version: z.string().nullable(),
    website: z.string().nullable(),
    login: z.array(z.string()).nullable(),
    install_methods: z.array(AgentInstallMethodSchema),
    /** Active or most recent one-click install job on this device (omitted when none). */
    install_job: AgentInstallJobSchema.optional(),
    /** True for built-in agents that have local launch overrides (command, args, or env vars). */
    customized: z.boolean(),
    /** True when the agent supports non-interactive sign-out on this device. */
    can_sign_out: z.boolean(),
    /** Effective temporary conversation subdirectories (resolved absolute paths on this device). */
    scratch_dirs: z.array(z.string()),
    /** Built-in catalog default temporary conversation subdirectories (`[]` for custom agents). */
    default_scratch_dirs: z.array(z.string()),
    /** Antigravity only: app data directory for newly created conversations (`null` for other agents). */
    agy_app_data_dir: AgyAppDataDirSchema.nullable(),
    /** Antigravity only: transport mode (`"acp"` default vs `"native"` Connect RPC). Omitted on other agents. */
    agy_transport: AgyTransportSchema.optional(),
    /** Codex only: opt-in bundled Go `codex-bridge` desktop integration. Omitted on other agents. */
    codex_desktop_bridge: z.boolean().optional(),
    auto_title: z.boolean().optional(),
    /** Subscription usage can be queried on this device via `subscription_usage`. */
    usage_supported: z.boolean(),
    /** Model providers can be managed and switched via CC Switch. */
    cc_switch_supported: z.boolean(),
    /**
     * Its sessions take side questions (`side_question`, the `/btw` command). Always sent; optional so clients still
     * read the list of a Connector from before it existed (absent: no).
     */
    side_question: z.boolean().optional(),
  })
  .meta({ id: "AgentInfo" });

export const AgentsListResponseSchema = z
  .object({ agents: z.array(AgentInfoSchema) })
  .meta({ id: "AgentsListResponse" });

export const AgentsEventSchema = z
  .object({
    type: z.enum(["snapshot", "upsert"]),
    /** `snapshot`: every agent. */
    agents: z.array(AgentInfoSchema).optional(),
    /** `upsert`: the agent that changed. */
    agent: AgentInfoSchema.optional(),
  })
  .meta({ id: "AgentsEvent" });

export const AgentSettingsResultSchema = z
  .object({
    settings: AgentSettingsSchema,
    restart_required: z.boolean(),
    restarted: z.boolean(),
  })
  .meta({ id: "AgentSettingsResult" });

export const RefreshSessionsResponseSchema = z
  .object({
    refreshed: z.array(z.string()),
    skipped: z.record(z.string(), z.string()),
  })
  .meta({ id: "RefreshSessionsResponse" });

export const RemoveCustomAgentResponseSchema = z
  .object({ agent_id: z.string(), removed: z.boolean() })
  .meta({ id: "RemoveCustomAgentResponse" });

export const InstallAgentResponseSchema = z
  .object({
    agent_id: z.string(),
    method: z.string(),
    state: z.enum(["succeeded", "failed"]),
    exit_code: z.number().int().nullable(),
    error: z.string().nullable(),
    /** The end of what the installer printed. */
    output: z.string(),
    installed: z.boolean(),
  })
  .meta({ id: "InstallAgentResponse" });

export const AgentUpdateStatusSchema = z.enum([
  "unsupported",
  "up_to_date",
  "update_available",
  "error",
]);

export const AgentUpdateInfoSchema = z
  .object({
    agent_id: z.string(),
    supported: z.boolean(),
    status: AgentUpdateStatusSchema,
    current_version: z.string().nullable(),
    latest_version: z.string().nullable(),
    update_available: z.boolean(),
    can_update: z.boolean(),
    update_method: z.enum(["native", "script", "npm", "brew", "winget"]).nullable(),
    update_command: z.string().nullable(),
    /** Desktop app that owns this installation's updates (e.g. Codex bundled inside ChatGPT.app). */
    update_managed_by: z.enum(["chatgpt_app", "codex_app"]).optional(),
    checked_at: z.string().nullable(),
    cached: z.boolean(),
    error: z.string().nullable(),
  })
  .meta({ id: "AgentUpdateInfo" });

export const CheckAgentUpdatesResponseSchema = z
  .object({
    updates: z.array(AgentUpdateInfoSchema),
  })
  .meta({ id: "CheckAgentUpdatesResponse" });

export const UpdateAgentOutcomeSchema = z.enum([
  "updated",
  "up_to_date",
  "unchanged",
  "unverified",
  "failed",
]);

export const UpdateAgentResponseSchema = z
  .object({
    agent_id: z.string(),
    method: z.string(),
    state: z.enum(["succeeded", "failed"]),
    /** Structured post-update verification outcome (optional for v3 backward compatibility). */
    outcome: UpdateAgentOutcomeSchema.optional(),
    /** Whether the agent executable is still present and installed after the update ran. */
    installed: z.boolean().optional(),
    exit_code: z.number().int().nullable(),
    error: z.string().nullable(),
    /** The end of what the updater printed. */
    output: z.string(),
    previous_version: z.string().nullable(),
    version: z.string().nullable(),
    restarted: z.boolean(),
    /** Non-null when restarting a previously running agent after the update failed. */
    restart_error: z.string().nullable().optional(),
  })
  .meta({ id: "UpdateAgentResponse" });

export const SignInResultSchema = z
  .object({
    status: z.enum(["authenticated", "pending_external", "terminal"]),
    account_label: z.string().optional(),
    url: z.string().optional(),
    user_code: z.string().optional(),
    instructions: z.string().optional(),
    /** `terminal`: run this in a terminal on the device (`aa.v3.Terminals/create`). */
    terminal: z.object({ command: z.string(), args: z.array(z.string()) }).optional(),
  })
  .meta({ id: "SignInResult" });

export const CancelSignInResponseSchema = z
  .object({
    agent_id: z.string(),
    cancelled: z.boolean(),
  })
  .meta({ id: "CancelSignInResponse" });

export const AgentAuthStatusSchema = z
  .object({
    agent_id: z.string(),
    status: z.enum(["authenticated", "unauthenticated", "unknown"]),
    account_label: z.string().nullable(),
    auth_method: z.string().nullable(),
    can_sign_in: z.boolean(),
    can_sign_out: z.boolean(),
    error: z.string().nullable(),
  })
  .meta({ id: "AgentAuthStatus" });

export const SignOutResultSchema = z
  .object({
    agent_id: z.string(),
    signed_out: z.boolean(),
    restarted: z.boolean(),
    message: z.string().nullable(),
  })
  .meta({ id: "SignOutResult" });

export const ProviderApiFormatSchema = z.enum(PROVIDER_API_FORMATS);

export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);

export const ProviderModelSpecSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    reasoning: ReasoningEffortSchema.nullable().optional(),
  })
  .meta({ id: "ProviderModelSpec" });

export const AppliedBindingSummarySchema = z
  .object({
    name: z.string(),
    base_url: z.string(),
    /** First 8 hex chars of sha256(apiKey) — never the raw API key. */
    key_fingerprint: z.string().max(16),
    format: ProviderApiFormatSchema,
    models: z.array(z.string()),
    model_names: z.record(z.string(), z.string()).optional(),
    model_reasoning: z.record(z.string(), ReasoningEffortSchema).optional(),
  })
  .meta({ id: "AppliedBindingSummary" });

export const ProviderAppCapabilitiesSchema = z
  .object({
    supported_formats: z.array(ProviderApiFormatSchema),
    default_format: ProviderApiFormatSchema,
    supports_multi_model: z.boolean(),
    requires_model: z.boolean(),
    /** True when CC Switch Desktop natively recognizes this agent's `app_type` in `~/.cc-switch/cc-switch.db`. */
    cc_switch_compatible: z.boolean(),
  })
  .meta({ id: "ProviderAppCapabilities" });

export const CcSwitchProviderInfoSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    base_url: z.string().nullable(),
    api_format: ProviderApiFormatSchema.nullable().optional(),
    model: z.string().nullable(),
    models: z.array(z.string()).optional(),
    model_specs: z.array(ProviderModelSpecSchema).optional(),
    /** The key itself never leaves the device. */
    has_key: z.boolean(),
    official: z.boolean(),
    current: z.boolean(),
    website: z.string().nullable(),
    /** Model Gateway binding metadata when this entry was applied from a cloud/account Profile. */
    source_provider_id: z.string().nullable().optional(),
    source_format: ProviderApiFormatSchema.nullable().optional(),
    applied_hash: z.string().nullable().optional(),
    applied_summary: AppliedBindingSummarySchema.nullable().optional(),
    applied_at: z.string().nullable().optional(),
  })
  .meta({ id: "CcSwitchProviderInfo" });

export const ListProvidersResponseSchema = z
  .object({
    agent_id: z.string(),
    /** The agent supports model provider management and single-active switching. */
    supported: z.boolean(),
    /** Provider database (`~/.cc-switch/cc-switch.db`) exists on this device. */
    available: z.boolean(),
    /** True when CC Switch's local proxy takeover is actively managing this agent. */
    proxy_active: z.boolean().optional(),
    selected_provider_id: z.string().nullable(),
    providers: z.array(CcSwitchProviderInfoSchema),
    capabilities: ProviderAppCapabilitiesSchema.nullable().optional(),
  })
  .meta({ id: "ListProvidersResponse" });

export const ProviderBindingInfoSchema = z
  .object({
    agent_id: z.string(),
    local_provider_id: z.string(),
    source_provider_id: z.string(),
    source_format: ProviderApiFormatSchema,
    applied_hash: z.string(),
    applied_summary: AppliedBindingSummarySchema,
    applied_at: z.string(),
    is_current: z.boolean(),
  })
  .meta({ id: "ProviderBindingInfo" });

export const ProviderBindingAgentStateSchema = z
  .object({
    agent_id: z.string(),
    installed: z.boolean(),
    current_provider_id: z.string().nullable(),
    proxy_active: z.boolean(),
    capabilities: ProviderAppCapabilitiesSchema,
  })
  .meta({ id: "ProviderBindingAgentState" });

export const ListProviderBindingsResponseSchema = z
  .object({
    bindings: z.array(ProviderBindingInfoSchema),
    agents: z.array(ProviderBindingAgentStateSchema),
  })
  .meta({ id: "ListProviderBindingsResponse" });

export const RemoveProviderResponseSchema = z
  .object({ provider_id: z.string(), removed: z.boolean() })
  .meta({ id: "RemoveProviderResponse" });

export const SwitchProviderResponseSchema = z
  .object({
    agent_id: z.string(),
    provider_id: z.string().nullable(),
    restart_required: z.boolean(),
    restarted: z.boolean(),
  })
  .meta({ id: "SwitchProviderResponse" });

export const SubscriptionUsageResponseSchema = z
  .object({
    agent_id: z.string(),
    supported: z.boolean(),
    cached: z.boolean(),
    usage: z
      .object({
        status: z.enum(["ok", "signed_out", "expired", "refresh_pending", "error"]),
        plan: z.string().nullable(),
        windows: z.array(
          z.object({ name: z.string(), used_percent: z.number(), resets_at: z.string().nullable() }),
        ),
        extra: z
          .object({
            enabled: z.boolean(),
            monthly_limit: z.number().nullable(),
            used: z.number().nullable(),
            currency: z.string().nullable(),
          })
          .nullable(),
        credits: z.number().nullable(),
        error: z.string().nullable(),
        queried_at: z.number(),
      })
      .nullable(),
  })
  .meta({ id: "SubscriptionUsageResponse" });

// ── Native Agent Configuration & Local Profile Schemas ───────────────────────────────────────────────────────────

export const AgentConfigModeSchema = z.enum(AGENT_CONFIG_MODES);
export const ModelVendorIdSchema = z.enum(MODEL_VENDOR_IDS);

export const AgentConfigModelSpecSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    reasoning: ReasoningEffortSchema.nullable().optional(),
    format: ProviderApiFormatSchema.optional(),
  })
  .meta({ id: "AgentConfigModelSpec" });

export const ProfileEndpointInputSchema = z
  .object({
    format: ProviderApiFormatSchema,
    base_url: z.string().min(1),
    api_key: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .meta({ id: "ProfileEndpointInput" });

export const LocalProfileEndpointSummarySchema = z
  .object({
    format: ProviderApiFormatSchema,
    base_url: z.string(),
    has_key: z.boolean(),
    key_fingerprint: z.string().nullable(),
    enabled: z.boolean(),
  })
  .meta({ id: "LocalProfileEndpointSummary" });

export const LocalProfileSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    has_key: z.boolean(),
    key_fingerprint: z.string().nullable(),
    key_preview: z.string().nullable(),
    endpoints: z.array(LocalProfileEndpointSummarySchema),
    models: z.array(AgentConfigModelSpecSchema),
    updated_at: z.string(),
  })
  .meta({ id: "LocalProfileSummary" });

export const ListLocalProfilesResponseSchema = z
  .object({
    profiles: z.array(LocalProfileSummarySchema),
  })
  .meta({ id: "ListLocalProfilesResponse" });

export const DeleteLocalProfileResponseSchema = z
  .object({
    profile_id: z.string(),
    removed: z.boolean(),
  })
  .meta({ id: "DeleteLocalProfileResponse" });

export const AgentConfigInspectionSchema = z
  .object({
    agent_id: z.string(),
    supports_model_config: z.boolean(),
    can_inspect: z.boolean(),
    installed: z.boolean().optional(),
    mode: AgentConfigModeSchema,
    supported_formats: z.array(ProviderApiFormatSchema),
    default_format: ProviderApiFormatSchema.nullable(),
    supports_multi_model: z.boolean(),
    requires_model: z.boolean(),
    config_paths: z.array(z.string()),
    active_profile_id: z.string().nullable(),
    active_profile_name: z.string().nullable(),
    active_format: ProviderApiFormatSchema.nullable(),
    base_url: z.string().nullable(),
    has_key: z.boolean(),
    key_fingerprint: z.string().nullable(),
    default_model: z.string().nullable(),
    models: z.array(AgentConfigModelSpecSchema),
    has_backup: z.boolean(),
    backup_created_at: z.string().nullable(),
    proxy_url: z.string().nullable(),
    warning: z.string().nullable(),
  })
  .meta({ id: "AgentConfigInspection" });

export const ListAgentConfigsResponseSchema = z
  .object({
    configs: z.array(AgentConfigInspectionSchema),
  })
  .meta({ id: "ListAgentConfigsResponse" });

export const AgentConfigFileChangeSchema = z
  .object({
    path: z.string(),
    action: z.enum(["create", "update", "delete", "unchanged"]),
    changes: z.array(z.string()),
  })
  .meta({ id: "AgentConfigFileChange" });

export const DiffAgentConfigResponseSchema = z
  .object({
    agent_id: z.string(),
    supports_model_config: z.boolean(),
    would_change: z.boolean(),
    files: z.array(AgentConfigFileChangeSchema),
    resolved_format: ProviderApiFormatSchema.nullable(),
    resolved_base_url: z.string().nullable(),
    resolved_default_model: z.string().nullable(),
    resolved_models: z.array(AgentConfigModelSpecSchema),
    will_create_backup: z.boolean(),
    warning: z.string().nullable(),
  })
  .meta({ id: "DiffAgentConfigResponse" });

export const ApplyAgentConfigResponseSchema = z
  .object({
    agent_id: z.string(),
    applied: z.boolean(),
    backup_created: z.boolean(),
    files_written: z.array(z.string()),
    inspection: AgentConfigInspectionSchema,
    restart_required: z.boolean().optional(),
    restarted: z.boolean().optional(),
  })
  .meta({ id: "ApplyAgentConfigResponse" });

export const RestoreAgentConfigItemSchema = z
  .object({
    agent_id: z.string(),
    restored: z.boolean(),
    had_backup: z.boolean(),
    files_restored: z.array(z.string()),
    inspection: AgentConfigInspectionSchema,
    restart_required: z.boolean().optional(),
    restarted: z.boolean().optional(),
  })
  .meta({ id: "RestoreAgentConfigItem" });

export const RestoreAgentConfigResponseSchema = z
  .object({
    agent_id: z.string(),
    restored: z.boolean(),
    had_backup: z.boolean(),
    files_restored: z.array(z.string()),
    inspection: AgentConfigInspectionSchema.nullable(),
    results: z.array(RestoreAgentConfigItemSchema).optional(),
    restart_required: z.boolean().optional(),
    restarted: z.boolean().optional(),
  })
  .meta({ id: "RestoreAgentConfigResponse" });

// ── Options & helpers ────────────────────────────────────────────────────────────────────────────────────────────

export interface InstallRunResult {
  exitCode: number | null;
  output: string;
  error?: string;
}

/** Runs an install or update command of the catalog (never a client's) and keeps the end of its output. */
export type InstallRunner = (
  command: string,
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onOutput?: (outputTail: string) => void },
) => Promise<InstallRunResult>;

const INSTALL_TIMEOUT_MS = 30 * 60_000;
const INSTALL_OUTPUT_THROTTLE_MS = 350;
const KEPT_OUTPUT = 8 * 1024;
const USAGE_TTL_MS = 10 * 60_000;
const USAGE_NON_OK_TTL_MS = 60_000;
const MAX_AGENTS_WATCH_QUEUE = 512;

function killInstallTree(pid: number | undefined, force: boolean, childAlive = true): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    const killer = execFile(
      "taskkill",
      ["/pid", String(pid), "/T", ...(force ? ["/F"] : [])],
      { windowsHide: true, timeout: 1500 },
      (err) => {
        if (!err || !childAlive) return;
        try {
          process.kill(pid, force ? "SIGKILL" : "SIGTERM");
        } catch {
          // already exited
        }
      },
    );
    killer.unref?.();
    return;
  }
  const sig: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, sig);
  } catch {
    if (childAlive) {
      try {
        process.kill(pid, sig);
      } catch {
        // ESRCH
      }
    }
  }
}

export const defaultInstallRunner: InstallRunner = (command, { timeoutMs, signal, env, onOutput }) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ exitCode: null, output: "", error: "install cancelled" });
      return;
    }
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? "powershell.exe" : "sh",
      windows
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            wrapWindowsPowerShellCommand(command),
          ]
        : ["-c", command],
      {
      stdio: ["ignore", "pipe", "pipe"],
      env: compactEnv(env ?? inheritedEnv()),
      detached: !windows,
      windowsHide: true,
    });
    let output = "";
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-KEPT_OUTPUT);
      onOutput?.(output);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    let settled = false;
    let killEscalation: NodeJS.Timeout | undefined;
    const clearEscalation = () => {
      if (killEscalation) {
        clearTimeout(killEscalation);
        killEscalation = undefined;
      }
    };
    const finish = (result: InstallRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const terminate = (errorMessage: string) => {
      killInstallTree(child.pid, false, child.exitCode === null && child.signalCode === null);
      if (!killEscalation) {
        killEscalation = setTimeout(() => {
          killEscalation = undefined;
          // Always escalate to the detached process group even if the outer `sh` exited on SIGTERM
          // (e.g. Linux `dash` leaving a SIGTERM-ignoring grandchild alive in `-child.pid`).
          killInstallTree(child.pid, true, child.exitCode === null && child.signalCode === null);
        }, 2_000);
        killEscalation.unref?.();
      }
      finish({ exitCode: null, output, error: errorMessage });
    };
    const onAbort = () => terminate("install cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      terminate(`the install did not finish in ${Math.round(timeoutMs / 60_000)} minutes`);
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (err) => {
      clearEscalation();
      finish({ exitCode: null, output, error: err.message });
    });
    child.on("close", (code) => {
      clearEscalation();
      finish({ exitCode: code, output });
    });
  });

export interface AgentsServiceOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  catalog: readonly CatalogAgent[];
  agentConfig?: AgentConfigEngine;
  ccSwitch?: CcSwitchStore;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
  installRunner?: InstallRunner;
  /** Managed npm installer/updater for `~/.agents-anywhere/tools/` (injectable for tests). */
  managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  /** On-demand built-in agent update checker (injectable for tests). */
  updateChecker?: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  /** Custom OS system proxy detector for service-proxy env injection (injectable for tests). */
  detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  /** Reads Claude / Codex / Antigravity subscription usage (default: the agent's own sign-in on this device). */
  usageReader?: (agent: UsageAgent) => Promise<SubscriptionUsage>;
  /** On-demand read-only auth status probe (injectable for tests). */
  authStatusReader?: (options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>;
  /** On-demand sign-out runner (injectable for tests). */
  signOutRunner?: (options: RunAgentSignOutOptions) => Promise<{ message: string | null }>;
  /** Answers side questions (default: a one-off headless run of the agent's own program). */
  sideQuestionRunner?: SideQuestionRunner;
  /** Asks on a hidden fork (`aap-fork` agents); tests replace it. */
  forkSideQuestionRunner?: typeof answerOnFork;
  sideQuestionTimeoutMs?: number;
  platform?: AgentPlatform;
  /** Optional base process environment override (injectable for tests). */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Windows handle-release delay after stopping an agent before updating (default 400ms; injectable for tests). */
  windowsUpdateSettleMs?: number;
  /** Windows retry delay when an update hits a transient file lock (default 1200ms; injectable for tests). */
  windowsUpdateRetryDelayMs?: number;
  /** Optional anonymized telemetry sink for install / update outcomes. */
  telemetry?: TelemetrySink;
}

function platformOf(): AgentPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function toMeshError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) return err;
  if (err instanceof AgentConfigError) {
    const code =
      err.code === "profile_not_found"
        ? "not_found"
        : err.code === "unsupported_agent" || err.code === "invalid_config"
          ? "invalid_argument"
          : "internal";
    return new MeshCallError(code, err.message, { retryable: false, details: { reason: err.code } });
  }
  if (err instanceof CcSwitchError) {
    const code =
      err.reason === "provider_not_found"
        ? "not_found"
        : err.reason === "provider_invalid"
          ? "invalid_argument"
          : err.reason === "cc_switch_missing"
            ? "failed_precondition"
            : err.reason === "cc_switch_unreadable"
              ? "unavailable"
              : "failed_precondition";
    return new MeshCallError(code, err.message, { retryable: false, details: { reason: err.reason } });
  }
  if (err instanceof AapError) {
    const code =
      err.code === "not_found"
        ? "not_found"
        : err.code === "invalid_argument"
          ? "invalid_argument"
          : err.code === "unauthenticated"
            ? "unauthenticated"
            : err.code === "unsupported_capability"
              ? "failed_precondition"
              : "internal";
    return new MeshCallError(code, err.message, { retryable: err.retryable, details: { reason: err.code } });
  }
  return new MeshCallError("internal", err instanceof Error ? err.message : String(err), { retryable: false });
}

function invalid(message: string, reason: string): MeshCallError {
  return new MeshCallError("invalid_argument", message, { retryable: false, details: { reason } });
}

function isAbsoluteOrHomeProgramPath(raw: string): boolean {
  if (raw.startsWith("/")) return true;
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) return true;
  if (/^[A-Za-z]:[\\/]/u.test(raw)) return true;
  if (raw.startsWith("\\\\")) return true;
  return false;
}

/**
 * Waits for `promise` while letting the caller stop waiting when `signal` aborts — without cancelling `promise`.
 * Used so detached background fetches (such as subscription usage lookups) finish and populate the device cache
 * even when a client closes its menu or cancels the RPC early.
 */
function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new MeshCallError("cancelled", "Request cancelled", { retryable: true }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new MeshCallError("cancelled", "Request cancelled", { retryable: true }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// ── Service ──────────────────────────────────────────────────────────────────────────────────────────────────────

@service("aa.v3.Agents", {
  targeted: true,
  description:
    "Device-level agent operations: installation scan, local agent settings (`state.db`), enable / disable / restart of agent processes, custom agents (ACP or native AAP), install and sign-in, CC Switch providers and subscription usage. Never exposes environment values or provider keys.",
})
export class AgentsService {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly catalog: readonly CatalogAgent[];
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;
  private readonly signingIn = new Map<string, AbortController>();
  private readonly installRunner: InstallRunner;
  private readonly hasCustomInstallRunner: boolean;
  private readonly managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  private readonly updateChecker: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  private readonly detectSystemProxyFn: () => Promise<DetectedSystemProxy>;
  private readonly usageReader: (agent: UsageAgent) => Promise<SubscriptionUsage>;
  private readonly authStatusReader: (options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>;
  private readonly signOutRunner: (options: RunAgentSignOutOptions) => Promise<{ message: string | null }>;
  private readonly sideQuestions: SideQuestionAsker;
  private readonly platform: AgentPlatform;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly now: () => number;
  private readonly windowsUpdateSettleMs: number;
  private readonly windowsUpdateRetryDelayMs: number;
  private readonly telemetry?: TelemetrySink;
  private readonly installing = new Set<string>();
  private readonly installJobs = new Map<string, AgentInstallJobInfo>();
  private readonly installJobNotifyTimers = new Map<string, NodeJS.Timeout>();
  private readonly inflightUsage = new Map<UsageAgent, { generation: number; promise: Promise<SubscriptionUsage> }>();
  private readonly usageGeneration = new Map<string, number>();
  private readonly inflightUpdates = new Map<string, { generation: number; promise: Promise<AgentUpdateInfo> }>();
  private readonly latestUpdateFingerprint = new Map<string, string>();
  private readonly updateGeneration = new Map<string, number>();

  constructor(options: AgentsServiceOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.catalog = options.catalog;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.telemetry = options.telemetry;
    this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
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
    this.authStatusReader = options.authStatusReader ?? readAgentAuthStatus;
    this.signOutRunner = options.signOutRunner ?? runAgentSignOut;
    this.usageReader =
      options.usageReader ??
      (async (agent) => {
        const agentId = agent === "antigravity" ? "antigravity" : agent;
        const agentProxy = this.effectiveProxyOf(agentId);
        if (agent === "antigravity") {
          const cfg = this.stateDb.getAgentConfig("antigravity");
          const agyCommand =
            cfg?.command ??
            this.hub.lastScanEntries().find((entry) => entry.agent_id === "antigravity")?.program ??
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
        const proxyFetch = createProxyFetch(() => this.effectiveProxyOf(agentId));
        if (agent === "claude") {
          const claudeDir = this.stateDb.getAgentConfig("claude")?.env?.CLAUDE_CONFIG_DIR?.trim();
          return readSubscriptionUsage(agent, { ...(claudeDir ? { claudeDir } : {}), fetch: proxyFetch });
        }
        const codexHome = this.stateDb.getAgentConfig("codex")?.env?.CODEX_HOME?.trim();
        return readSubscriptionUsage(agent, { ...(codexHome ? { codexHome } : {}), fetch: proxyFetch });
      });
    this.sideQuestions = new SideQuestionAsker({
      hub: this.hub,
      stateDb: this.stateDb,
      catalog: this.catalog,
      detectSystemProxy: () => this.detectSystemProxyFn(),
      toMeshError,
      ...(options.sideQuestionRunner ? { runner: options.sideQuestionRunner } : {}),
      ...(options.forkSideQuestionRunner ? { forkRunner: options.forkSideQuestionRunner } : {}),
      ...(options.sideQuestionTimeoutMs !== undefined ? { timeoutMs: options.sideQuestionTimeoutMs } : {}),
    });
    this.platform = options.platform ?? platformOf();
    this.env = options.env;
    this.now = options.now ?? Date.now;
    this.windowsUpdateSettleMs = options.windowsUpdateSettleMs ?? 400;
    this.windowsUpdateRetryDelayMs = options.windowsUpdateRetryDelayMs ?? 1200;
  }

  /** Clients only: MCP and the control plane never reach agent operations. Client calls are device activity. */
  private assertAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") throw mcpForbiddenError("aa.v3.Agents");
    this.hub.noteActivity();
    return caller;
  }

  private requireKnown(agentId: string): void {
    if (!this.hub.isKnownAgent(agentId)) {
      throw new MeshCallError("not_found", `Unknown agent: ${agentId}`, { retryable: false, details: { reason: "agent_not_found", agent_id: agentId } });
    }
  }

  private customAgent(agentId: string) {
    if (findCatalogAgent(this.catalog, agentId) !== undefined) return null;
    return this.stateDb.getCustomAgent(agentId);
  }

  private effectiveProxyOf(agentId: string): ProxyConfig {
    const custom = this.customAgent(agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    if (custom) {
      return config?.proxy ?? custom.proxy ?? { ...DEFAULT_PROXY_CONFIG };
    }
    return config?.proxy ?? { ...DEFAULT_PROXY_CONFIG };
  }

  private isBuiltInCustomized(agentId: string): boolean {
    if (this.customAgent(agentId)) return false;
    const cfg = this.stateDb.getAgentConfig(agentId);
    if (!cfg) return false;
    const hasArgs =
      agentSupportsArgs(this.catalog, agentId, null) && cfg.args !== null && cfg.args.length > 0;
    const hasEnv = cfg.env !== null && Object.keys(cfg.env).length > 0;
    const hasProxy =
      cfg.proxy != null &&
      (cfg.proxy.mode !== DEFAULT_PROXY_CONFIG.mode || cfg.proxy.url !== null || cfg.proxy.noProxy !== null);
    return cfg.command !== null || hasArgs || hasEnv || hasProxy;
  }

  private infoOf(
    agentId: string,
    scan: readonly AgentScanEntry[],
    ccProviderIds?: Partial<Record<CcSwitchApp, string>>,
  ) {
    const runtime = this.hub.runtimeInfo(agentId);
    const entry = scan.find((e) => e.agent_id === agentId);
    const ccApp = ccSwitchAppOf(agentId);
    let currentProviderId: string | null = null;
    if (this.agentConfig) {
      currentProviderId =
        this.agentConfig.backups.getManagedState(agentId)?.profileId ??
        this.agentConfig.legacyCurrentId(agentId) ??
        null;
    } else if (ccApp && this.ccSwitch) {
      if (ccProviderIds !== undefined) {
        currentProviderId = ccProviderIds[ccApp] ?? null;
      } else {
        try {
          currentProviderId = this.ccSwitch.currentId(ccApp) ?? null;
        } catch {
          currentProviderId = null;
        }
      }
    }
    const installed = entry?.installed ?? false;
    const rawInstallJob = this.installJobs.get(agentId);
    const installJob =
      rawInstallJob && !(installed && rawInstallJob.state === "failed") ? rawInstallJob : undefined;
    return {
      ...runtime,
      provider_id: currentProviderId,
      installed,
      program: entry?.program ?? null,
      missing: entry?.missing ?? null,
      version: entry?.version ?? null,
      website: entry?.website ?? null,
      login: entry?.login ?? null,
      install_methods: entry?.install_methods ?? [],
      ...(installJob ? { install_job: installJob } : {}),
      customized: this.isBuiltInCustomized(agentId),
      can_sign_out: installed && agentCanSignOut(this.catalog, agentId),
      scratch_dirs: this.hub.effectiveScratchDirs(agentId),
      default_scratch_dirs: this.hub.defaultScratchDirs(agentId),
      agy_app_data_dir: this.hub.effectiveAgyAppDataDir(agentId),
      ...(this.hub.effectiveAgyTransport(agentId) !== undefined
        ? { agy_transport: this.hub.effectiveAgyTransport(agentId) }
        : {}),
      ...(this.hub.effectiveCodexDesktopBridge(agentId) !== undefined
        ? { codex_desktop_bridge: this.hub.effectiveCodexDesktopBridge(agentId) }
        : {}),
      auto_title: this.hub.effectiveAutoTitle(agentId),
      usage_supported: usageAgentOf(agentId) !== undefined,
      cc_switch_supported: this.providerCapabilitiesFor(agentId) !== null,
      side_question: (entry?.installed ?? false) && this.sideQuestions.kindOf(agentId) !== undefined,
    };
  }

  private settingsOf(agentId: string) {
    const custom = this.customAgent(agentId);
    if (custom) {
      return {
        agent_id: agentId,
        kind: "custom" as const,
        name: custom.name,
        protocol: custom.protocol,
        enabled: custom.enabled,
        command: custom.command,
        args: custom.args,
        supports_args: true,
        base_args: [] as string[],
        env_keys: Object.keys(custom.env).sort(),
        scratch_dirs: this.hub.effectiveScratchDirs(agentId),
        default_scratch_dirs: [],
        agy_app_data_dir: null,
        proxy: proxyConfigToWire(this.effectiveProxyOf(agentId)),
        updated_at: custom.updatedAt,
      };
    }
    const catalogAgent = findCatalogAgent(this.catalog, agentId);
    const config = this.stateDb.getAgentConfig(agentId);
    const supportsArgs = agentSupportsArgs(this.catalog, agentId, null);
    return {
      agent_id: agentId,
      kind: "builtin" as const,
      name: catalogAgent?.name ?? agentId,
      protocol: catalogAgent?.protocol ?? ("acp" as const),
      enabled: config?.enabled ?? false,
      command: config?.command ?? null,
      args: supportsArgs ? (config?.args ?? null) : null,
      supports_args: supportsArgs,
      base_args: baseArgsForAgent(this.catalog, agentId, null),
      env_keys: Object.keys(config?.env ?? {}).sort(),
      scratch_dirs: this.hub.effectiveScratchDirs(agentId),
      default_scratch_dirs: this.hub.defaultScratchDirs(agentId),
      agy_app_data_dir: this.hub.effectiveAgyAppDataDir(agentId),
      ...(this.hub.effectiveAgyTransport(agentId) !== undefined
        ? { agy_transport: this.hub.effectiveAgyTransport(agentId) }
        : {}),
      ...(this.hub.effectiveCodexDesktopBridge(agentId) !== undefined
        ? { codex_desktop_bridge: this.hub.effectiveCodexDesktopBridge(agentId) }
        : {}),
      auto_title: this.hub.effectiveAutoTitle(agentId),
      proxy: proxyConfigToWire(this.effectiveProxyOf(agentId)),
      updated_at: config?.updatedAt ?? null,
    };
  }

  private async list_(force: boolean) {
    const scan = await this.hub.scan(force);
    const ids = this.hub.knownAgentIds();
    const ccApps = [...new Set(ids.map((id) => ccSwitchAppOf(id)).filter((a): a is CcSwitchApp => a !== undefined))];
    let ccProviderIds: Partial<Record<CcSwitchApp, string>> = {};
    if (!this.agentConfig && this.ccSwitch && ccApps.length > 0) {
      try {
        ccProviderIds = this.ccSwitch.currentIds(ccApps);
      } catch {
        // Keep runtime values if CC Switch DB is temporarily unreadable.
      }
    }
    return { agents: ids.map((id) => this.infoOf(id, scan, ccProviderIds)) };
  }

  // ── Listing ────────────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "List every known agent (catalog and custom) with its installation state from the 30s scan cache, process status, sleeping flag, restart_required and last error. Never returns environment values.",
    output: AgentsListResponseSchema,
  })
  async list(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.list_(false);
  }

  @stream({
    description:
      "Stream agent state: a full snapshot first, then an upsert for each agent whose status, settings or enabled flag changes.",
    output: AgentsEventSchema,
  })
  async *watch(ctx: RpcContext) {
    this.assertAllowed(ctx);
    if (ctx.signal.aborted) return;
    const pending: string[] = [];
    let notify: (() => void) | null = null;
    const unsubscribe = this.hub.subscribeRuntime((agentId) => {
      if (pending.length >= MAX_AGENTS_WATCH_QUEUE) {
        pending.shift();
      }
      pending.push(agentId);
      const fn = notify;
      notify = null;
      fn?.();
    });
    const onAbort = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const first = await this.list_(false);
      yield { type: "snapshot" as const, agents: first.agents };
      while (!ctx.signal.aborted) {
        const next = pending.shift();
        if (next === undefined) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
          continue;
        }
        if (!this.hub.isKnownAgent(next)) {
          const snapshot = await this.list_(false);
          yield { type: "snapshot" as const, agents: snapshot.agents };
          continue;
        }
        yield { type: "upsert" as const, agent: this.infoOf(next, this.hub.lastScanEntries()) };
      }
    } finally {
      unsubscribe();
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }

  @mutates({
    description:
      "Scan the device again for installed agents, bypassing the 30s cache, and return the list. Looks for programs and asks them for --version; never launches an agent.",
    idempotent: true,
    output: AgentsListResponseSchema,
  })
  async refresh_scan(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.list_(true);
  }

  @mutates({
    description:
      "Refresh the session list of running agents (all, or one agent_id) into the cache and push it to watchers. Wakes a sleeping device first; refreshes within 2s of the previous one are skipped.",
    idempotent: true,
    input: { agent_id: z.string().min(1).optional() },
    output: RefreshSessionsResponseSchema,
  })
  async refresh_sessions(agent_id: string | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    try {
      const targets = agent_id ? [agent_id] : this.hub.enabledAgentIds();
      if (agent_id) this.requireKnown(agent_id);
      await Promise.all(targets.filter((id) => this.hub.isEnabled(id)).map((id) => this.hub.ensureStarted(id).catch(() => undefined)));
      return await this.hub.refreshSessions(agent_id ? { agentId: agent_id } : {});
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Settings ───────────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description: "Read an agent's local settings: command / extra args overrides, base args, environment variable names (never values), scratch dirs, Antigravity storage dir and automatic titles where supported.",
    input: { agent_id: z.string().min(1) },
    output: AgentSettingsSchema,
  })
  async get_settings(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    return this.settingsOf(agent_id);
  }

  @mutates({
    description:
      "Change an agent's local settings. command / args / scratch_dirs / agy_app_data_dir / auto_title use null to clear to defaults. env_set adds or replaces variables and env_remove deletes names (values are write-only). Launch-affecting changes mark restart_required, or restart the running process when restart_if_running is true.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      name: z.string().min(1).max(80).optional(),
      command: z.string().min(1).nullable().optional(),
      args: z.array(z.string()).nullable().optional(),
      env_set: z.record(z.string(), z.string()).optional(),
      env_remove: z.array(z.string()).optional(),
      restart_if_running: z.boolean().optional(),
      scratch_dirs: z.array(z.string()).nullable().optional(),
      agy_app_data_dir: AgyAppDataDirSchema.nullable().optional(),
      auto_title: z.boolean().nullable().optional(),
      proxy: ProxySettingsInputSchema.nullable().optional(),
      validate_command: z.boolean().optional(),
      agy_transport: AgyTransportSchema.nullable().optional(),
      codex_desktop_bridge: z.boolean().nullable().optional(),
    },
    output: AgentSettingsResultSchema,
  })
  async update_settings(
    agent_id: string,
    name: string | undefined,
    command: string | null | undefined,
    args: string[] | null | undefined,
    env_set: Record<string, string> | undefined,
    env_remove: string[] | undefined,
    restart_if_running: boolean | undefined,
    scratch_dirs: string[] | null | undefined,
    agy_app_data_dir: AgyAppDataDir | null | undefined,
    auto_title: boolean | null | undefined,
    proxy: z.infer<typeof ProxySettingsInputSchema> | null | undefined,
    validate_command: boolean | undefined,
    agy_transport: AgyTransport | null | undefined,
    codex_desktop_bridge: boolean | null | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const custom = this.customAgent(agent_id);
    let normalizedCommand: string | null | undefined = command;
    if (validate_command === true && typeof command === "string") {
      const trimmed = command.trim();
      if (!trimmed || !isAbsoluteOrHomeProgramPath(trimmed)) {
        throw invalid("Enter a full path starting with /, ~, or a Windows drive letter", "program_relative");
      }
      const nodePlat: NodeJS.Platform =
        this.platform === "windows" ? "win32" : this.platform === "macos" ? "darwin" : "linux";
      const resolved = findProgram([trimmed], { env: inheritedEnv(), platform: nodePlat });
      if (!resolved) {
        throw invalid(`No runnable program found at ${trimmed}`, "program_not_found");
      }
      normalizedCommand = resolved;
    }
    if (!agentSupportsArgs(this.catalog, agent_id, custom) && args !== undefined && args !== null && args.length > 0) {
      throw invalid(`${agent_id} does not support custom CLI arguments`, "args_unsupported");
    }
    if (agy_app_data_dir !== undefined && agy_app_data_dir !== null && agent_id !== "antigravity") {
      throw invalid(`${agent_id} does not support agy_app_data_dir`, "agy_app_data_dir_unsupported");
    }
    if (agy_transport !== undefined && agy_transport !== null && agent_id !== "antigravity") {
      throw invalid(`${agent_id} does not support agy_transport`, "agy_transport_unsupported");
    }
    if (codex_desktop_bridge !== undefined && codex_desktop_bridge !== null && agent_id !== "codex") {
      throw invalid(`${agent_id} does not support codex_desktop_bridge`, "codex_desktop_bridge_unsupported");
    }
    if (auto_title !== undefined && this.hub.effectiveAutoTitle(agent_id) === undefined) {
      throw invalid(`${agent_id} does not support auto_title`, "auto_title_unsupported");
    }
    let normalizedProxy: ProxyConfig | null | undefined = undefined;
    if (proxy !== undefined) {
      if (proxy === null) {
        normalizedProxy = null;
      } else {
        try {
          normalizedProxy = validateProxyConfigInput(proxy);
        } catch (err) {
          throw invalid(err instanceof Error ? err.message : "Invalid proxy settings", "invalid_proxy");
        }
      }
    }
    let normalizedScratchDirs: string[] | null | undefined = undefined;
    if (scratch_dirs !== undefined) {
      if (scratch_dirs === null) {
        normalizedScratchDirs = null;
      } else {
        const deduped: string[] = [];
        for (const raw of scratch_dirs) {
          if (!raw.trim()) continue;
          let resolved: string;
          try {
            resolved = resolveScratchDir(raw);
          } catch (err) {
            throw invalid(
              err instanceof Error ? err.message : "Invalid scratch directory",
              "scratch_dir_too_broad",
            );
          }
          if (!deduped.includes(resolved)) deduped.push(resolved);
        }
        normalizedScratchDirs = deduped;
      }
    }
    try {
      const touchesEnv = env_set !== undefined || env_remove !== undefined;
      const mergeEnv = (current: Record<string, string> | null | undefined): Record<string, string> => {
        const next = { ...(current ?? {}), ...(env_set ?? {}) };
        for (const key of env_remove ?? []) delete next[key];
        return next;
      };
      if (custom) {
        if (normalizedCommand === null) throw invalid("a custom agent needs a command", "command_required");
        this.stateDb.upsertCustomAgent({
          agentId: custom.agentId,
          name: name ?? custom.name,
          protocol: custom.protocol,
          command: normalizedCommand ?? custom.command,
          args: args === undefined ? custom.args : (args ?? []),
          env: touchesEnv ? mergeEnv(custom.env) : custom.env,
          scratchDirs: normalizedScratchDirs === undefined ? custom.scratchDirs : (normalizedScratchDirs ?? []),
          ...(normalizedProxy !== undefined ? { proxy: normalizedProxy } : {}),
          enabled: custom.enabled,
        });
        if (normalizedProxy !== undefined && this.stateDb.getAgentConfig(agent_id)) {
          this.stateDb.upsertAgentConfig(agent_id, { proxy: normalizedProxy });
        }
      } else {
        const existing = this.stateDb.getAgentConfig(agent_id);
        this.stateDb.upsertAgentConfig(agent_id, {
          ...(normalizedCommand !== undefined ? { command: normalizedCommand } : {}),
          ...(args !== undefined ? { args } : {}),
          ...(touchesEnv ? { env: mergeEnv(existing?.env) } : {}),
          ...(normalizedScratchDirs !== undefined ? { scratchDirs: normalizedScratchDirs } : {}),
          ...(agy_app_data_dir !== undefined ? { agyAppDataDir: agy_app_data_dir } : {}),
          ...(agy_transport !== undefined ? { agyTransport: agy_transport } : {}),
          ...(codex_desktop_bridge !== undefined ? { codexDesktopBridge: codex_desktop_bridge } : {}),
          ...(auto_title !== undefined ? { autoTitle: auto_title } : {}),
          ...(normalizedProxy !== undefined ? { proxy: normalizedProxy } : {}),
        });
      }
      if (normalizedCommand !== undefined || (agent_id === "dsh" && (args !== undefined || touchesEnv))) {
        clearBadExecutableCache();
        this.cacheDb.invalidateAgentsScan();
        this.invalidateAgentUpdate(agent_id);
        if (validate_command === true) {
          await this.hub.scan(true).catch(() => undefined);
        }
      }
      if (normalizedScratchDirs !== undefined) {
        this.hub.pruneAutoScratchProjects();
      }
      if (agy_app_data_dir !== undefined) {
        this.hub.applyAgyAppDataDir(agent_id);
      }
      const launchChanged =
        command !== undefined ||
        args !== undefined ||
        touchesEnv ||
        normalizedProxy !== undefined ||
        agy_transport !== undefined ||
        codex_desktop_bridge !== undefined;
      if (touchesEnv || normalizedProxy !== undefined) this.invalidateUsage(agent_id);
      const outcome = launchChanged
        ? await this.hub.onAgentSettingsChanged(agent_id, { restartIfRunning: restart_if_running === true })
        : { restart_required: false, restarted: false };
      if (
        launchChanged ||
        name !== undefined ||
        normalizedScratchDirs !== undefined ||
        agy_app_data_dir !== undefined ||
        auto_title !== undefined
      ) {
        this.hub.notifyAgentChanged(agent_id);
      }
      return { settings: this.settingsOf(agent_id), ...outcome };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Custom agents ──────────────────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Add a custom agent that speaks ACP (adapted to AAP) or native AAP over stdio. The agent_id becomes part of composite session ids, so it must be new, without ':'. It starts disabled unless enabled is true.",
    input: {
      agent_id: z.string().min(1).max(64),
      name: z.string().min(1).max(80),
      protocol: AgentProtocolSchema,
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      enabled: z.boolean().optional(),
      proxy: ProxySettingsInputSchema.nullable().optional(),
    },
    output: AgentInfoSchema,
  })
  async add_custom(
    agent_id: string,
    name: string,
    protocol: "acp" | "aap",
    command: string,
    args: string[] | undefined,
    env: Record<string, string> | undefined,
    enabled: boolean | undefined,
    proxy: z.infer<typeof ProxySettingsInputSchema> | null | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    if (!AGENT_ID_PATTERN.test(agent_id)) throw invalid("agent_id must be letters, digits, '_', '.' or '-' (no ':')", "invalid_agent_id");
    if (this.hub.isKnownAgent(agent_id)) {
      throw new MeshCallError("failed_precondition", `An agent with id ${agent_id} already exists`, { retryable: false, details: { reason: "agent_exists", agent_id } });
    }
    let normalizedProxy: ProxyConfig | null = null;
    if (proxy !== undefined && proxy !== null) {
      try {
        normalizedProxy = validateProxyConfigInput(proxy);
      } catch (err) {
        throw invalid(err instanceof Error ? err.message : "Invalid proxy settings", "invalid_proxy");
      }
    }
    this.stateDb.upsertCustomAgent({
      agentId: agent_id,
      name,
      protocol,
      command,
      args: args ?? [],
      env: env ?? {},
      proxy: normalizedProxy,
      enabled: false,
    });
    this.cacheDb.invalidateAgentsScan();
    if (enabled) await this.hub.enableAgent(agent_id);
    const scan = await this.hub.scan(true);
    this.hub.notifyAgentChanged(agent_id);
    return this.infoOf(agent_id, scan);
  }

  @mutates({
    description: "Remove a custom agent for good: stop its process, delete its settings and forget its sessions on this device. Built-in agents cannot be removed.",
    destructive: true,
    input: { agent_id: z.string().min(1) },
    output: RemoveCustomAgentResponseSchema,
  })
  async remove_custom(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    if (!this.customAgent(agent_id)) {
      if (findCatalogAgent(this.catalog, agent_id)) throw invalid("built-in agents cannot be removed", "builtin_agent");
      return { agent_id, removed: false };
    }
    await this.hub.dropRuntime(agent_id);
    this.hub.purgeAgentSessions(agent_id);
    const removed = this.stateDb.removeCustomAgent(agent_id);
    await this.hub.onAgentSettingsChanged(agent_id);
    if (removed) {
      this.hub.notifyAgentChanged(agent_id);
    }
    return { agent_id, removed };
  }

  // ── Process lifecycle ──────────────────────────────────────────────────────────────────────────────────────────

  private async infoNow(agentId: string) {
    return this.infoOf(agentId, this.hub.lastScanEntries().length > 0 ? this.hub.lastScanEntries() : await this.hub.scan(false));
  }

  @mutates({
    description:
      "Enable an agent: persist the flag and start its process in the background. Answers at once with status `starting`; follow `watch` (or list again) for `running` or `error` with `last_error`.",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: AgentInfoSchema,
  })
  async enable(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    await this.hub.enableAgentSoon(agent_id);
    return this.infoNow(agent_id);
  }

  @mutates({
    description: "Disable an agent: persist the flag, stop its process and clear its cached session list (sessions come back when it is enabled again).",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: AgentInfoSchema,
  })
  async disable(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    await this.hub.disableAgent(agent_id);
    return this.infoNow(agent_id);
  }

  @mutates({
    description: "Restart an enabled agent: stop the process (freeing its in-memory timelines) and start it with the current settings.",
    input: { agent_id: z.string().min(1) },
    output: AgentInfoSchema,
  })
  async restart(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    try {
      await this.hub.restartAgent(agent_id);
    } catch (err) {
      throw toMeshError(err);
    }
    return this.infoNow(agent_id);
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

  private invalidateAgentUpdate(agentId: string): void {
    this.updateGeneration.set(agentId, (this.updateGeneration.get(agentId) ?? 0) + 1);
    this.latestUpdateFingerprint.delete(agentId);
    const prefix = `${agentId}\0`;
    for (const key of [...this.inflightUpdates.keys()]) {
      if (key.startsWith(prefix)) this.inflightUpdates.delete(key);
    }
    this.cacheDb.invalidateAgentUpdates(agentId);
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

  // ── Install, update & sign-in ──────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Install a built-in agent with one of the catalog's install commands for this platform (method id, default: the preferred one). Commands come from the catalog, never from the client, and honor the device's service proxy. Runs to completion in the background on the device even if the caller disconnects, streaming progress via `watch`, and returns the end of its output.",
    input: { agent_id: z.string().min(1), method: z.enum(["script", "npm", "brew", "winget", "uv"]).optional() },
    output: InstallAgentResponseSchema,
  })
  async install(agent_id: string, method: AgentInstallMethod["id"] | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    const catalogAgent = findCatalogAgent(this.catalog, agent_id);
    if (!catalogAgent) throw invalid(`${agent_id} is not an agent with an installer`, "no_installer");
    const methods = installMethods(catalogAgent, this.platform);
    const chosen = method ? methods.find((m) => m.id === method) : methods[0];
    if (!chosen) throw invalid(`${catalogAgent.name} has no ${method ?? "install"} method for ${this.platform}`, "no_install_method");
    if (this.installing.has(agent_id)) {
      throw new MeshCallError("failed_precondition", `${catalogAgent.name} is already being installed`, { retryable: false, details: { reason: "install_in_progress" } });
    }
    this.installing.add(agent_id);
    const startedAt = new Date(this.now()).toISOString();
    this.installJobs.set(agent_id, {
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
    this.flushInstallJobNotify(agent_id);

    // Run detached from `ctx.signal` so closing the install dialog or refreshing the page never interrupts an in-flight install.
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
              this.updateInstallJob(agent_id, {
                stage: ev.stage,
                progress: ev.progress,
                ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
                ...(ev.output !== undefined ? { output: ev.output } : {}),
              });
            },
          });
        } else {
          this.updateInstallJob(agent_id, { stage: "installing", progress: null }, { immediate: true });
          result = await this.installRunner(prepareInstallCommandForPlatform(chosen.command, chosen.id, this.platform), {
            timeoutMs: INSTALL_TIMEOUT_MS,
            env,
            onOutput: (outputTail) => {
              this.updateInstallJob(agent_id, { output: outputTail });
            },
          });
        }
        this.updateInstallJob(
          agent_id,
          { stage: "verifying", progress: 92, output: result.output },
          { immediate: true },
        );
        clearBadExecutableCache();
        this.invalidateAgentUpdate(agent_id);
        const scan = await this.hub.scan(true);
        const postEntry = scan.find((e) => e.agent_id === agent_id);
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
        this.cacheDb.invalidateAgentCaps(agent_id);
        const endedAt = new Date(this.now()).toISOString();
        const trimmedOutput = result.output.slice(-KEPT_OUTPUT);
        this.updateInstallJob(
          agent_id,
          {
            state: succeeded ? "succeeded" : "failed",
            stage: succeeded ? "succeeded" : "failed",
            progress: succeeded ? 100 : (this.installJobs.get(agent_id)?.progress ?? null),
            ended_at: endedAt,
            exit_code: result.exitCode,
            error: errorMsg,
            output: trimmedOutput,
          },
          { immediate: true },
        );
        this.telemetry?.recordAgentLifecycle({
          agentId: agent_id,
          op: "install",
          outcome: succeeded ? "ok" : "error",
          ...(succeeded ? {} : { errorCode: classifyAgentInstallErrorCode(errorMsg, trimmedOutput) }),
        });
        return {
          agent_id,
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
          agentId: agent_id,
          op: "install",
          outcome: "error",
          errorCode: classifyRuntimeErrorCode(err),
        });
        this.updateInstallJob(
          agent_id,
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
        this.installing.delete(agent_id);
        const pendingTimer = this.installJobNotifyTimers.get(agent_id);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          this.installJobNotifyTimers.delete(agent_id);
        }
      }
    })();

    // Prevent unhandled rejections if the caller disconnects before the detached install throws.
    jobPromise.catch(() => undefined);
    return awaitWithSignal(jobPromise, ctx.signal);
  }

  @query({
    description:
      "Check for available updates for installed built-in agents (all installed agents when agent_id is omitted). Results are cached on the device for 6 hours unless force is true; network probes honor the device's service proxy.",
    input: {
      agent_id: z.string().min(1).optional(),
      force: z.boolean().optional(),
    },
    output: CheckAgentUpdatesResponseSchema,
  })
  async check_updates(agent_id: string | undefined, force: boolean | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    if (agent_id) this.requireKnown(agent_id);
    const scan =
      force === true
        ? await this.hub.scan(true)
        : this.hub.lastScanEntries().length > 0
          ? this.hub.lastScanEntries()
          : await this.hub.scan(false);

    const targets = agent_id
      ? [agent_id]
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
        results[idx] = await awaitWithSignal(
          this.checkOneAgentUpdateDetached(id, entry, fp),
          ctx.signal,
        );
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return { updates: results };
  }

  @mutates({
    description:
      "One-click update an installed built-in agent using its detected package manager or native updater (honoring the device's service proxy), rescan its version, and restart it if it was running.",
    input: { agent_id: z.string().min(1) },
    output: UpdateAgentResponseSchema,
  })
  async update(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const catalogAgent = findCatalogAgent(this.catalog, agent_id);
    if (!catalogAgent) {
      throw invalid(`${agent_id} does not support one-click updates`, "update_unsupported");
    }
    const preScan =
      this.hub.lastScanEntries().length > 0 ? this.hub.lastScanEntries() : await this.hub.scan(false);
    const entry = preScan.find((e) => e.agent_id === agent_id);
    if (!entry?.installed) {
      throw new MeshCallError("failed_precondition", `${catalogAgent.name} is not installed on this device`, {
        retryable: false,
        details: { reason: "agent_not_installed", agent_id },
      });
    }
    const program = this.stateDb.getAgentConfig(agent_id)?.command ?? entry.program;
    const originInfo = resolveInstallOrigin(agent_id, program, this.platform);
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
            agent_id,
            ...(managedApp ? { update_managed_by: managedApp } : {}),
          },
        },
      );
    }
    if (this.installing.has(agent_id)) {
      throw new MeshCallError("failed_precondition", `${catalogAgent.name} is already being installed or updated`, {
        retryable: false,
        details: { reason: "install_in_progress", agent_id },
      });
    }

    this.installing.add(agent_id);
    const previousVersion = entry.version;
    const currentFingerprint = buildAgentUpdateSourceFingerprint(
      entry.version,
      program,
      this.platform,
      originInfo.origin,
    );
    const cachedUpdate = this.cacheDb.getAgentUpdate<AgentUpdateInfo>(agent_id);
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
    const runtimeBefore = this.hub.runtimeInfo(agent_id);
    const wasRunning =
      runtimeBefore.enabled && (runtimeBefore.status === "running" || runtimeBefore.status === "starting");
    const mustStopBeforeSwap = Boolean(plan.stagedBinary) || this.platform === "windows";
    const shouldDropBeforeSwap = mustStopBeforeSwap && (wasRunning || (this.platform === "windows" && runtimeBefore.status !== "disabled"));
    let stoppedBeforeUpdate = false;
    let restartAttempted = false;
    let binaryCorrupted = false;

    const sleepBrief = async (ms: number): Promise<void> => {
      if (ms <= 0 || ctx.signal.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    const stopCodexDaemonIfWindows = async (env: NodeJS.ProcessEnv): Promise<void> => {
      if (this.platform !== "windows" || agent_id !== "codex" || ctx.signal.aborted) return;
      try {
        await this.installRunner(buildCodexDaemonStopCommand(program, "windows"), {
          timeoutMs: 5_000,
          signal: ctx.signal,
          env,
        });
      } catch {
        // Older Codex builds lack `app-server daemon stop`; ignore best-effort failures.
      }
    };

    try {
      if (shouldDropBeforeSwap) {
        await this.hub.dropRuntime(agent_id);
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
        if (stoppedBeforeUpdate || agent_id === "codex") {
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
            signal: ctx.signal,
            platform: nodePlat,
          });
        }
        return runAgentUpdatePlan(plan, {
          runner: this.installRunner,
          timeoutMs: INSTALL_TIMEOUT_MS,
          signal: ctx.signal,
          env,
          platform: this.platform,
        });
      };
      let result = await executeUpdatePlan();
      if (
        this.platform === "windows" &&
        !ctx.signal.aborted &&
        (result.exitCode !== 0 || result.error !== undefined) &&
        isWindowsFileLockOutput(result)
      ) {
        await stopCodexDaemonIfWindows(env);
        await sleepBrief(this.windowsUpdateRetryDelayMs);
        result = await executeUpdatePlan();
      }
      if (
        agent_id === "codex" &&
        plan.method === "native" &&
        !ctx.signal.aborted &&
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
            signal: ctx.signal,
            env: fallbackEnv,
          });
        }
      }
      const commandSucceeded = result.exitCode === 0 && result.error === undefined;
      clearBadExecutableCache();
      this.cacheDb.invalidateAgentsScan();
      this.cacheDb.invalidateAgentCaps(agent_id);
      this.invalidateAgentUpdate(agent_id);
      const postScan = await this.hub.scan(true);
      const postEntry = postScan.find((e) => e.agent_id === agent_id);
      const postInstalled = postEntry?.installed === true;
      const postVersion = postEntry?.version ?? null;
      const postProgram = this.stateDb.getAgentConfig(agent_id)?.command ?? postEntry?.program ?? program;

      let corruptedError: string | null = null;
      if (commandSucceeded && postInstalled && postProgram) {
        const check = await verifyInstalledAgentBinary(postProgram, { env, platform: nodePlat });
        if (!check.ok) {
          binaryCorrupted = true;
          corruptedError = `Updated executable appears corrupted or incomplete (${check.reason}). Clear your package manager cache and reinstall.`;
        }
      }

      const classified = classifyPostUpdateOutcome({
        agentId: agent_id,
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
          const restartedEntry = await this.hub.restartAgent(agent_id);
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
      this.hub.notifyAgentChanged(agent_id);
      const updateOk = classified.state === "succeeded";
      this.telemetry?.recordAgentLifecycle({
        agentId: agent_id,
        op: "update",
        outcome: updateOk ? "ok" : "error",
        ...(updateOk ? {} : { errorCode: classifyAgentInstallErrorCode(classified.error, result.output) }),
      });

      return {
        agent_id,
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
          await this.hub.restartAgent(agent_id).catch(() => undefined);
          this.hub.notifyAgentChanged(agent_id);
        }
      } finally {
        this.installing.delete(agent_id);
      }
    }
  }

  @mutates({
    description:
      "Sign in to an agent. With a method id of the agent (from aap.v1.Agents/get_agents) it authenticates through the agent; with 'aa:program' (or when the agent offers none and the catalog knows its login command) it returns the terminal command to run on the device.",
    input: {
      agent_id: z.string().min(1),
      method_id: z.string().min(1).optional(),
      input: z.record(z.string(), z.string()).optional(),
    },
    output: SignInResultSchema,
  })
  async sign_in(agent_id: string, method_id: string | undefined, input: Record<string, string> | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const catalogAgent = findCatalogAgent(this.catalog, agent_id);
    const wantsProgram = method_id === "aa:program" || (method_id === undefined && catalogAgent?.login !== undefined);
    try {
      if (wantsProgram) {
        if (!catalogAgent?.login) throw invalid(`${agent_id} has no sign-in command`, "no_login_command");
        const scan = await this.hub.scan(false);
        const program =
          this.stateDb.getAgentConfig(agent_id)?.command ??
          scan.find((e) => e.agent_id === agent_id)?.program ??
          findProgram(catalogAgent.programs, {
            folders: [...(catalogAgent.folders ?? []), ...managedToolsCatalogFolders()],
          }) ??
          catalogAgent.programs[0] ??
          agent_id;
        const resolved = resolveSpawnCommand(program, [...catalogAgent.login]);
        if (!resolved.windowsVerbatimArguments) {
          return { status: "terminal" as const, terminal: { command: resolved.file, args: resolved.args } };
        }
        return { status: "terminal" as const, terminal: { command: program, args: [...catalogAgent.login] } };
      }
      if (!method_id) throw invalid("method_id is required", "method_required");
      await this.hub.ensureStarted(agent_id);
      this.signingIn.get(agent_id)?.abort();
      const controller = new AbortController();
      this.signingIn.set(agent_id, controller);
      const onRpcAbort = () => controller.abort();
      ctx.signal.addEventListener("abort", onRpcAbort, { once: true });
      try {
        const authPromise = this.hub.authenticate(
          { agent: agent_id, method_id, ...(input ? { input } : {}) },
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
        this.invalidateUsage(agent_id);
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
        ctx.signal.removeEventListener("abort", onRpcAbort);
        if (this.signingIn.get(agent_id) === controller) {
          this.signingIn.delete(agent_id);
        }
      }
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description: "Cancel an in-flight agent sign-in attempt on this device.",
    idempotent: true,
    input: { agent_id: z.string().min(1) },
    output: CancelSignInResponseSchema,
  })
  async cancel_sign_in(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const controller = this.signingIn.get(agent_id);
    if (!controller) {
      return { agent_id, cancelled: false };
    }
    this.signingIn.delete(agent_id);
    controller.abort();
    return { agent_id, cancelled: true };
  }

  @query({
    description:
      "Read an agent's current sign-in status on this device (read-only: never exposes tokens or secrets, and only probed on demand).",
    input: { agent_id: z.string().min(1) },
    output: AgentAuthStatusSchema,
  })
  async auth_status(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const catalogAgent = findCatalogAgent(this.catalog, agent_id);
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanEntry = scan.find((e) => e.agent_id === agent_id);
    const config = this.stateDb.getAgentConfig(agent_id);
    const custom = this.customAgent(agent_id);
    const program = config?.command ?? custom?.command ?? scanEntry?.program ?? null;
    const env = custom?.env ?? config?.env ?? undefined;
    const installed = Boolean(scanEntry?.installed || config?.command);
    const cachedUsageRow = this.cacheDb.getSubscriptionUsage<SubscriptionUsage>(agent_id);
    const cachedUsageTtl = cachedUsageRow?.data.status === "ok" ? USAGE_TTL_MS : USAGE_NON_OK_TTL_MS;
    const cachedUsage =
      cachedUsageRow && this.now() - Date.parse(cachedUsageRow.updatedAt) < cachedUsageTtl
        ? cachedUsageRow.data
        : undefined;
    let activeProvider: ActiveAgentProviderHint | null = null;
    if (this.agentConfig) {
      const hint = this.agentConfig.authHintForAgent(agent_id);
      if (hint?.active) {
        activeProvider = { name: hint.label ?? "Model Profile", hasKey: true, official: false };
      }
    } else {
      const ccApp = ccSwitchAppOf(agent_id);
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
        agentId: agent_id,
        catalogAgent,
        installed,
        program,
        env,
        activeProvider,
        runtimeDescriptor: this.hub.lastDescriptor(agent_id),
        cachedUsage,
        ...(agent_id === "antigravity"
          ? { readUsage: () => this.fetchUsageDetached("antigravity", "antigravity") }
          : {}),
        signal: ctx.signal,
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Sign out of an agent on this device using its native CLI logout command or ACP logout. Invalidates cached subscription usage and restarts the agent if running.",
    destructive: true,
    input: { agent_id: z.string().min(1) },
    output: SignOutResultSchema,
  })
  async sign_out(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const catalogAgent = findCatalogAgent(this.catalog, agent_id);
    if (!agentCanSignOut(this.catalog, agent_id)) {
      throw new MeshCallError("failed_precondition", `${agent_id} does not support sign-out`, {
        retryable: false,
        details: { reason: "sign_out_unsupported", agent_id },
      });
    }
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanEntry = scan.find((e) => e.agent_id === agent_id);
    const config = this.stateDb.getAgentConfig(agent_id);
    const program = config?.command ?? scanEntry?.program ?? null;
    const env = config?.env ?? undefined;
    try {
      const result = await this.signOutRunner({
        agentId: agent_id,
        catalogAgent,
        program,
        env,
        acpLogout:
          agent_id === "antigravity"
            ? async (signal) => {
                await this.hub.ensureStarted(agent_id);
                await this.hub.authenticate({ agent: agent_id, method_id: "logout" }, { ...(signal ? { signal } : {}) });
              }
            : undefined,
        signal: ctx.signal,
      });
      this.stateDb.deleteLastSessionConfig(agent_id);
      this.invalidateUsage(agent_id);
      this.cacheDb.invalidateAgentCaps(agent_id);
      let restarted = false;
      if (this.hub.runtimeInfo(agent_id).status === "running") {
        await this.hub.restartAgent(agent_id).catch(() => undefined);
        restarted = true;
      }
      this.hub.notifyAgentChanged(agent_id);
      return {
        agent_id,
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

  // ── Model providers (CC Switch compatible store + native config sync) ─────────────────────────────────────────

  private formatBindingSummary(summary: AppliedBindingSummary, fallbackFormat: ProviderApiFormat) {
    const format: ProviderApiFormat = isValidApiFormat(summary.format) ? summary.format : fallbackFormat;
    let modelReasoning: Record<string, ReasoningEffort> | undefined;
    if (summary.model_reasoning) {
      const cleaned: Record<string, ReasoningEffort> = {};
      for (const [k, v] of Object.entries(summary.model_reasoning)) {
        if (isValidReasoningEffort(v)) cleaned[k] = v;
      }
      if (Object.keys(cleaned).length > 0) modelReasoning = cleaned;
    }
    return {
      name: summary.name,
      base_url: summary.base_url,
      key_fingerprint: summary.key_fingerprint,
      format,
      models: [...summary.models],
      ...(summary.model_names && Object.keys(summary.model_names).length > 0
        ? { model_names: { ...summary.model_names } }
        : {}),
      ...(modelReasoning ? { model_reasoning: modelReasoning } : {}),
    };
  }

  private providerInfo(p: CcSwitchProvider, binding?: ProviderBindingRecord | null, fallbackFormat: ProviderApiFormat = "openai-completions") {
    const sourceFormat: ProviderApiFormat | null =
      binding && isValidApiFormat(binding.sourceFormat) ? binding.sourceFormat : binding ? fallbackFormat : null;
    return {
      id: p.id,
      name: p.name,
      base_url: p.baseUrl ?? null,
      api_format: p.apiFormat ?? null,
      model: p.model ?? null,
      models: p.models ?? [],
      ...(p.modelSpecs && p.modelSpecs.length > 0 ? { model_specs: p.modelSpecs } : {}),
      has_key: p.hasKey,
      official: p.official,
      current: p.current,
      website: p.website ?? null,
      source_provider_id: binding?.sourceProviderId ?? null,
      source_format: sourceFormat,
      applied_hash: binding?.appliedHash ?? null,
      applied_summary: binding ? this.formatBindingSummary(binding.appliedSummary, sourceFormat ?? fallbackFormat) : null,
      applied_at: binding?.appliedAt ?? null,
    };
  }

  private providerCapabilitiesFor(agentId: string): {
    supportedFormats: readonly ProviderApiFormat[];
    defaultFormat: ProviderApiFormat;
    supportsMultiModel: boolean;
    requiresModel: boolean;
    ccSwitchCompatible: boolean;
    ccApp?: CcSwitchApp;
  } | null {
    const ccApp = ccSwitchAppOf(agentId);
    if (this.agentConfig) {
      const driver = getAgentConfigDriver(agentId);
      if (driver?.capabilities.supportsModelConfig) {
        return {
          supportedFormats: driver.capabilities.supportedFormats,
          defaultFormat:
            driver.capabilities.defaultFormat ??
            driver.capabilities.supportedFormats[0] ??
            "openai-completions",
          supportsMultiModel: driver.capabilities.supportsMultiModel,
          requiresModel: driver.capabilities.requiresModel,
          ccSwitchCompatible: ccApp ? providerCapabilitiesForApp(ccApp).ccSwitchCompatible : false,
          ...(ccApp ? { ccApp } : {}),
        };
      }
    }
    if (!ccApp) return null;
    const legacy = providerCapabilitiesForApp(ccApp);
    return {
      supportedFormats: legacy.supportedFormats,
      defaultFormat: legacy.defaultFormat,
      supportsMultiModel: legacy.supportsMultiModel,
      requiresModel: legacy.requiresModel,
      ccSwitchCompatible: legacy.ccSwitchCompatible,
      ccApp,
    };
  }

  private providerCapabilitiesInfo(caps: {
    supportedFormats: readonly ProviderApiFormat[];
    defaultFormat: ProviderApiFormat;
    supportsMultiModel: boolean;
    requiresModel: boolean;
    ccSwitchCompatible: boolean;
  }) {
    return {
      supported_formats: [...caps.supportedFormats],
      default_format: caps.defaultFormat,
      supports_multi_model: caps.supportsMultiModel,
      requires_model: caps.requiresModel,
      cc_switch_compatible: caps.ccSwitchCompatible,
    };
  }

  private requireProviderSupport(agentId: string) {
    this.requireKnown(agentId);
    const caps = this.providerCapabilitiesFor(agentId);
    if (!caps || (!this.agentConfig && !caps.ccApp)) {
      throw invalid(`${agentId} does not support model provider management`, "provider_unsupported");
    }
    return caps;
  }

  @query({
    description:
      "List the model providers and capabilities of a supported agent on this device, without API keys. Routed through the native Agent Configuration Engine (zero external SQLite dependency).",
    input: { agent_id: z.string().min(1) },
    output: ListProvidersResponseSchema,
  })
  async list_providers(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const caps = this.providerCapabilitiesFor(agent_id);
    if (!caps) {
      return {
        agent_id,
        supported: false,
        available: false,
        proxy_active: false,
        selected_provider_id: null,
        providers: [],
        capabilities: null,
      };
    }
    try {
      const bindingByLocalId = new Map(
        this.stateDb.listProviderBindingsForAgent(agent_id).map((b) => [b.localProviderId, b]),
      );
      if (this.agentConfig) {
        const listed = this.agentConfig.legacyListProviders(agent_id);
        const info = this.agentConfig.inspect(agent_id);
        return {
          agent_id,
          supported: true,
          available: listed.available,
          proxy_active: info.mode === "external_proxy",
          selected_provider_id: listed.selectedId,
          providers: listed.providers.map((p) => this.providerInfo(p, bindingByLocalId.get(p.id), caps.defaultFormat)),
          capabilities: this.providerCapabilitiesInfo(caps),
        };
      }
      if (!this.ccSwitch || !caps.ccApp) {
        return {
          agent_id,
          supported: true,
          available: false,
          proxy_active: false,
          selected_provider_id: null,
          providers: [],
          capabilities: this.providerCapabilitiesInfo(caps),
        };
      }
      const listed = this.ccSwitch.list(caps.ccApp);
      const proxyActive = this.ccSwitch.isProxyTakeoverActive(caps.ccApp);
      const selected = listed.providers.find((p) => p.current)?.id ?? null;
      return {
        agent_id,
        supported: true,
        available: listed.available,
        proxy_active: proxyActive,
        selected_provider_id: selected,
        providers: listed.providers.map((p) => this.providerInfo(p, bindingByLocalId.get(p.id), caps.defaultFormat)),
        capabilities: this.providerCapabilitiesInfo(caps),
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @query({
    description:
      "List all provider bindings on this device together with each supported agent's installation, active provider, proxy state, and capabilities in a single lightweight query. Never returns API keys.",
    output: ListProviderBindingsResponseSchema,
  })
  async list_provider_bindings(ctx: RpcContext) {
    this.assertAllowed(ctx);
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanById = new Map(scan.map((entry) => [entry.agent_id, entry]));

    if (this.agentConfig) {
      const supportedAgents = this.hub
        .knownAgentIds()
        .map((agentId) => {
          const caps = this.providerCapabilitiesFor(agentId);
          return caps ? { agentId, caps } : null;
        })
        .filter((x): x is { agentId: string; caps: NonNullable<ReturnType<AgentsService["providerCapabilitiesFor"]>> } => x !== null);
      const currentByAgent = new Map<string, string | null>();
      const existingByAgent = new Map<string, Set<string>>();
      const proxyByAgent = new Map<string, boolean>();
      for (const { agentId } of supportedAgents) {
        const listed = this.agentConfig.legacyListProviders(agentId);
        const info = this.agentConfig.inspect(agentId);
        currentByAgent.set(agentId, listed.selectedId);
        existingByAgent.set(agentId, new Set(listed.providers.map((p) => p.id)));
        proxyByAgent.set(agentId, info.mode === "external_proxy");
      }
      const capsByAgentId = new Map(supportedAgents.map((a) => [a.agentId, a.caps]));
      const bindings = [];
      for (const record of this.stateDb.listProviderBindings()) {
        const caps = capsByAgentId.get(record.agentId);
        if (!caps) continue;
        const existingIds = existingByAgent.get(record.agentId);
        if (!existingIds || !existingIds.has(record.localProviderId)) continue;
        const sourceFormat: ProviderApiFormat = isValidApiFormat(record.sourceFormat)
          ? record.sourceFormat
          : caps.defaultFormat;
        bindings.push({
          agent_id: record.agentId,
          local_provider_id: record.localProviderId,
          source_provider_id: record.sourceProviderId,
          source_format: sourceFormat,
          applied_hash: record.appliedHash,
          applied_summary: this.formatBindingSummary(record.appliedSummary, sourceFormat),
          applied_at: record.appliedAt,
          is_current: currentByAgent.get(record.agentId) === record.localProviderId,
        });
      }
      const agents = supportedAgents.map(({ agentId, caps }) => ({
        agent_id: agentId,
        installed: scanById.get(agentId)?.installed ?? false,
        current_provider_id: currentByAgent.get(agentId) ?? null,
        proxy_active: Boolean(proxyByAgent.get(agentId)),
        capabilities: this.providerCapabilitiesInfo(caps),
      }));
      return { bindings, agents };
    }

    const supportedAgents = this.hub
      .knownAgentIds()
      .map((agentId) => {
        const app = ccSwitchAppOf(agentId);
        return app ? { agentId, app } : null;
      })
      .filter((x): x is { agentId: string; app: CcSwitchApp } => x !== null);

    const ccApps = [...new Set(supportedAgents.map((a) => a.app))];
    let inspected: ReturnType<CcSwitchStore["inspectApps"]> = {
      currentIds: {},
      existingIdsByApp: {},
      proxyActive: {},
    };
    if (this.ccSwitch) {
      try {
        inspected = this.ccSwitch.inspectApps(ccApps);
      } catch {
        // Keep empty inspection state if CC Switch DB is temporarily unreadable.
      }
    }

    const appByAgentId = new Map(supportedAgents.map((a) => [a.agentId, a.app]));
    const bindings = [];
    for (const record of this.stateDb.listProviderBindings()) {
      const app = appByAgentId.get(record.agentId);
      if (!app) continue;
      const existingIds = inspected.existingIdsByApp[app];
      if (!existingIds || !existingIds.has(record.localProviderId)) continue;
      const caps = providerCapabilitiesForApp(app);
      const sourceFormat: ProviderApiFormat = isValidApiFormat(record.sourceFormat)
        ? record.sourceFormat
        : caps.defaultFormat;
      bindings.push({
        agent_id: record.agentId,
        local_provider_id: record.localProviderId,
        source_provider_id: record.sourceProviderId,
        source_format: sourceFormat,
        applied_hash: record.appliedHash,
        applied_summary: this.formatBindingSummary(record.appliedSummary, sourceFormat),
        applied_at: record.appliedAt,
        is_current: inspected.currentIds[app] === record.localProviderId,
      });
    }

    const agents = supportedAgents.map(({ agentId, app }) => ({
      agent_id: agentId,
      installed: scanById.get(agentId)?.installed ?? false,
      current_provider_id: inspected.currentIds[app] ?? null,
      proxy_active: Boolean(inspected.proxyActive[app]),
      capabilities: this.providerCapabilitiesInfo(providerCapabilitiesForApp(app)),
    }));

    return { bindings, agents };
  }

  @mutates({
    description:
      "Switch an agent's active model provider (writes the agent's real native config or launch env). Pass provider_id=null to restore native/official sign-in.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      provider_id: z.string().min(1).nullable(),
      restart_if_running: z.boolean().optional(),
    },
    output: SwitchProviderResponseSchema,
  })
  async switch_provider(
    agent_id: string,
    provider_id: string | null,
    restart_if_running: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const caps = this.requireProviderSupport(agent_id);
    try {
      const switched = this.agentConfig
        ? this.agentConfig.legacySwitchProvider(agent_id, provider_id)
        : this.ccSwitch!.switch(caps.ccApp!, provider_id);
      // Clear any legacy AA-only override so managed processes also read the switched live config.
      const custom = this.customAgent(agent_id);
      if (custom && custom.providerId !== null) {
        this.stateDb.upsertCustomAgent({ ...custom, providerId: null });
      } else {
        const existing = this.stateDb.getAgentConfig(agent_id);
        if (existing && existing.providerId !== null) {
          this.stateDb.upsertAgentConfig(agent_id, { providerId: null });
        }
      }
      this.stateDb.deleteLastSessionConfig(agent_id);
      this.invalidateUsage(agent_id);
      this.cacheDb.invalidateAgentCaps(agent_id);
      const outcome = await this.hub.onAgentSettingsChanged(agent_id, {
        restartIfRunning: restart_if_running === true,
        force: true,
      });
      this.hub.notifyAgentChanged(agent_id);
      return {
        agent_id,
        provider_id: switched.providerId,
        ...outcome,
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Add or edit a legacy per-agent model provider entry. Editing the currently active provider also reapplies the agent's native live config on disk. The key is write-only.",
    input: {
      agent_id: z.string().min(1),
      provider_id: z.string().min(1).optional(),
      name: z.string().min(1).max(120),
      base_url: z.string().min(1),
      api_key: z.string().min(1).optional(),
      model: z.string().optional(),
      api_format: ProviderApiFormatSchema.optional(),
      models: z.array(z.string()).optional(),
      model_specs: z.array(ProviderModelSpecSchema).optional(),
      source_provider_id: z.string().min(1).max(128).optional(),
      source_format: ProviderApiFormatSchema.optional(),
      applied_hash: z.string().min(1).max(128).optional(),
      applied_summary: AppliedBindingSummarySchema.optional(),
    },
    output: CcSwitchProviderInfoSchema,
  })
  async save_provider(
    agent_id: string,
    provider_id: string | undefined,
    name: string,
    base_url: string,
    api_key: string | undefined,
    model: string | undefined,
    api_format: ProviderApiFormat | undefined,
    models: string[] | undefined,
    model_specs: ProviderModelSpec[] | undefined,
    source_provider_id: string | undefined,
    source_format: ProviderApiFormat | undefined,
    applied_hash: string | undefined,
    applied_summary: z.infer<typeof AppliedBindingSummarySchema> | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const caps = this.requireProviderSupport(agent_id);
    try {
      const saveInput = {
        name,
        baseUrl: base_url,
        ...(api_key !== undefined ? { apiKey: api_key } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(api_format !== undefined ? { apiFormat: api_format } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(model_specs !== undefined ? { modelSpecs: model_specs } : {}),
      };
      const saved = this.agentConfig
        ? this.agentConfig.legacySaveProvider(agent_id, saveInput, provider_id)
        : this.ccSwitch!.save(caps.ccApp!, saveInput, provider_id);
      let binding: ProviderBindingRecord | null = null;
      if (source_provider_id && applied_hash && applied_summary) {
        const effectiveFormat = source_format ?? applied_summary.format ?? saved.apiFormat ?? caps.defaultFormat;
        binding = this.stateDb.upsertProviderBinding({
          agentId: agent_id,
          localProviderId: saved.id,
          sourceProviderId: source_provider_id,
          sourceFormat: effectiveFormat,
          appliedHash: applied_hash,
          appliedSummary: applied_summary,
        });
      } else if (provider_id !== undefined) {
        this.stateDb.deleteProviderBinding(agent_id, saved.id);
      }
      if (provider_id && saved.current) {
        this.stateDb.deleteLastSessionConfig(agent_id);
        this.invalidateUsage(agent_id);
        this.cacheDb.invalidateAgentCaps(agent_id);
        await this.hub.onAgentSettingsChanged(agent_id, { restartIfRunning: true, force: true });
        this.hub.notifyAgentChanged(agent_id);
      }
      return this.providerInfo(saved, binding, caps.defaultFormat);
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Remove a saved provider entry. Refuses the currently active provider.",
    destructive: true,
    input: { agent_id: z.string().min(1), provider_id: z.string().min(1) },
    output: RemoveProviderResponseSchema,
  })
  async remove_provider(agent_id: string, provider_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    const caps = this.requireProviderSupport(agent_id);
    try {
      const { removed } = this.agentConfig
        ? this.agentConfig.legacyRemoveProvider(agent_id, provider_id)
        : this.ccSwitch!.remove(caps.ccApp!, provider_id);
      if (removed) {
        this.stateDb.deleteProviderBinding(agent_id, provider_id);
      }
      return { provider_id, removed };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Native Agent Configuration & Local Profile RPCs ───────────────────────────────────────────────────────────

  private requireAgentConfigEngine(): AgentConfigEngine {
    if (!this.agentConfig) {
      throw new MeshCallError(
        "failed_precondition",
        "Native agent configuration engine is not initialized on this host",
        { retryable: false, details: { reason: "agent_config_unavailable" } },
      );
    }
    return this.agentConfig;
  }

  private async notifyNativeConfigChanged(
    agentId: string,
    restartIfRunning: boolean,
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    const known = this.hub.knownAgentIds().includes(agentId);
    if (!known) return { restart_required: false, restarted: false };
    this.stateDb.deleteLastSessionConfig(agentId);
    this.invalidateUsage(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    const outcome = await this.hub.onAgentSettingsChanged(agentId, {
      restartIfRunning,
      force: true,
    });
    this.hub.notifyAgentChanged(agentId);
    return outcome;
  }

  @query({
    description:
      "List real-time native model configuration diagnostics for all supported and read-only inspectable agents on this device (mode, active profile, masked key fingerprint, models, backup status, dead-proxy warnings). Never returns plaintext API keys.",
    input: { agent_ids: z.array(z.string().min(1)).optional() },
    output: ListAgentConfigsResponseSchema,
  })
  async list_agent_configs(agent_ids: string[] | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const installedById = new Map(scan.map((entry) => [entry.agent_id, entry.installed]));
    const configs = engine.listConfigs(agent_ids).map((cfg) => ({
      ...cfg,
      ...(installedById.has(cfg.agent_id) ? { installed: installedById.get(cfg.agent_id)! } : {}),
    }));
    return { configs };
  }

  @query({
    description:
      "Inspect a single agent's real-time native configuration state on this device (official_auth, aa_profile, custom_external, external_proxy, or unconfigured). Never returns plaintext API keys.",
    input: { agent_id: z.string().min(1) },
    output: AgentConfigInspectionSchema,
  })
  async inspect_agent_config(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    try {
      const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
      const scanEntry = scan.find((e) => e.agent_id === agent_id);
      const info = engine.inspect(agent_id);
      return {
        ...info,
        ...(scanEntry ? { installed: scanEntry.installed } : {}),
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @query({
    description:
      "List device-local Model Profiles stored on this machine (endpoints, models, key fingerprints and masked previews). Never returns plaintext API keys.",
    output: ListLocalProfilesResponseSchema,
  })
  async list_local_profiles(ctx: RpcContext) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    return { profiles: engine.listLocalProfiles() };
  }

  @mutates({
    description:
      "Create or update a device-local Model Profile stored privately (0600) on this machine. API keys are write-only and never returned.",
    idempotent: true,
    input: {
      id: z.string().min(1).max(120).optional(),
      name: z.string().min(1).max(120),
      default_api_key: z.string().nullable().optional(),
      endpoints: z.array(ProfileEndpointInputSchema).min(1),
      models: z.array(AgentConfigModelSpecSchema).optional(),
    },
    output: LocalProfileSummarySchema,
  })
  async upsert_local_profile(
    id: string | undefined,
    name: string,
    default_api_key: string | null | undefined,
    endpoints: ProfileEndpointInput[],
    models: AgentModelSpec[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    try {
      return engine.upsertLocalProfile({
        ...(id !== undefined ? { id } : {}),
        name,
        ...(default_api_key !== undefined ? { default_api_key } : {}),
        endpoints,
        ...(models !== undefined ? { models } : {}),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description: "Delete a device-local Model Profile by id or name.",
    destructive: true,
    input: { profile_id: z.string().min(1) },
    output: DeleteLocalProfileResponseSchema,
  })
  async delete_local_profile(profile_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    try {
      const res = engine.deleteLocalProfile(profile_id);
      return { profile_id: res.id ?? profile_id, removed: res.removed };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @query({
    description:
      "Dry-run preview of applying a local or inline Model Profile to an agent's real native config files without modifying disk.",
    input: {
      agent_id: z.string().min(1),
      profile_id: z.string().min(1).nullable().optional(),
      profile_name: z.string().min(1).max(120).nullable().optional(),
      base_url: z.string().min(1).nullable().optional(),
      api_key: z.string().min(1).nullable().optional(),
      api_format: ProviderApiFormatSchema.nullable().optional(),
      endpoints: z.array(ProfileEndpointInputSchema).nullable().optional(),
      models: z.array(AgentConfigModelSpecSchema).nullable().optional(),
      default_model: z.string().min(1).nullable().optional(),
      vendors: z.array(ModelVendorIdSchema).nullable().optional(),
      model_ids: z.array(z.string().min(1)).nullable().optional(),
      best_only: z.boolean().optional(),
    },
    output: DiffAgentConfigResponseSchema,
  })
  async diff_agent_config(
    agent_id: string,
    profile_id: string | null | undefined,
    profile_name: string | null | undefined,
    base_url: string | null | undefined,
    api_key: string | null | undefined,
    api_format: ProviderApiFormat | null | undefined,
    endpoints: ProfileEndpointInput[] | null | undefined,
    models: AgentModelSpec[] | null | undefined,
    default_model: string | null | undefined,
    vendors: ModelVendorId[] | null | undefined,
    model_ids: string[] | null | undefined,
    best_only: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    try {
      const applyInput: AgentConfigApplyInput = {
        ...(profile_id !== undefined ? { profile_id } : {}),
        ...(profile_name !== undefined ? { profile_name } : {}),
        ...(base_url !== undefined ? { base_url } : {}),
        ...(api_key !== undefined ? { api_key } : {}),
        ...(api_format !== undefined ? { api_format } : {}),
        ...(endpoints !== undefined ? { endpoints } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(default_model !== undefined ? { default_model } : {}),
        ...(vendors !== undefined ? { vendors } : {}),
        ...(model_ids !== undefined ? { model_ids } : {}),
        ...(best_only !== undefined ? { best_only } : {}),
      };
      return engine.diff(agent_id, applyInput);
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Atomically write direct native model configuration (endpoints, write-only API keys, vendor/model-filtered clean models, custom display names & reasoning) into an agent's real config files. Captures an immutable first-takeover backup before modifying non-AA configs and refreshes agent state.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      profile_id: z.string().min(1).nullable().optional(),
      profile_name: z.string().min(1).max(120).nullable().optional(),
      base_url: z.string().min(1).nullable().optional(),
      api_key: z.string().min(1).nullable().optional(),
      api_format: ProviderApiFormatSchema.nullable().optional(),
      endpoints: z.array(ProfileEndpointInputSchema).nullable().optional(),
      models: z.array(AgentConfigModelSpecSchema).nullable().optional(),
      default_model: z.string().min(1).nullable().optional(),
      vendors: z.array(ModelVendorIdSchema).nullable().optional(),
      model_ids: z.array(z.string().min(1)).nullable().optional(),
      best_only: z.boolean().optional(),
      restart_if_running: z.boolean().optional(),
    },
    output: ApplyAgentConfigResponseSchema,
  })
  async apply_agent_config(
    agent_id: string,
    profile_id: string | null | undefined,
    profile_name: string | null | undefined,
    base_url: string | null | undefined,
    api_key: string | null | undefined,
    api_format: ProviderApiFormat | null | undefined,
    endpoints: ProfileEndpointInput[] | null | undefined,
    models: AgentModelSpec[] | null | undefined,
    default_model: string | null | undefined,
    vendors: ModelVendorId[] | null | undefined,
    model_ids: string[] | null | undefined,
    best_only: boolean | undefined,
    restart_if_running: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    try {
      const applyInput: AgentConfigApplyInput = {
        ...(profile_id !== undefined ? { profile_id } : {}),
        ...(profile_name !== undefined ? { profile_name } : {}),
        ...(base_url !== undefined ? { base_url } : {}),
        ...(api_key !== undefined ? { api_key } : {}),
        ...(api_format !== undefined ? { api_format } : {}),
        ...(endpoints !== undefined ? { endpoints } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(default_model !== undefined ? { default_model } : {}),
        ...(vendors !== undefined ? { vendors } : {}),
        ...(model_ids !== undefined ? { model_ids } : {}),
        ...(best_only !== undefined ? { best_only } : {}),
      };
      const applied = engine.apply(agent_id, applyInput);
      const outcome = await this.notifyNativeConfigChanged(applied.agent_id, restart_if_running !== false);
      return {
        ...applied,
        ...outcome,
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Restore a single agent (or 'all' managed/proxied agents) losslessly back to its pre-takeover original backup configuration while preserving user settings added later.",
    idempotent: true,
    input: {
      agent_id: z.string().min(1),
      restart_if_running: z.boolean().optional(),
    },
    output: RestoreAgentConfigResponseSchema,
  })
  async restore_agent_config(
    agent_id: string,
    restart_if_running: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const engine = this.requireAgentConfigEngine();
    try {
      if (agent_id.trim().toLowerCase() === "all") {
        const items = engine.restoreAll();
        const enriched = [];
        let anyRestartRequired = false;
        let anyRestarted = false;
        for (const item of items) {
          const outcome = await this.notifyNativeConfigChanged(item.agent_id, restart_if_running !== false);
          if (outcome.restart_required) anyRestartRequired = true;
          if (outcome.restarted) anyRestarted = true;
          enriched.push({ ...item, ...outcome });
        }
        return {
          agent_id: "all",
          restored: true,
          had_backup: enriched.some((r) => r.had_backup),
          files_restored: enriched.flatMap((r) => r.files_restored),
          inspection: null,
          results: enriched,
          restart_required: anyRestartRequired,
          restarted: anyRestarted,
        };
      }
      const res = engine.restore(agent_id);
      const outcome = await this.notifyNativeConfigChanged(res.agent_id, restart_if_running !== false);
      return {
        ...res,
        ...outcome,
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Subscription usage ─────────────────────────────────────────────────────────────────────────────────────────

  private invalidateUsage(agentId: string): void {
    this.usageGeneration.set(agentId, (this.usageGeneration.get(agentId) ?? 0) + 1);
    const agent = usageAgentOf(agentId);
    if (agent) this.inflightUsage.delete(agent);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  /**
   * Starts (or joins) a detached per-agent usage fetch that runs to completion even if the requesting RPC
   * disconnects or times out. Successful / auth-state results are persisted to `cache.db` so later calls return
   * immediately from device cache.
   */
  private fetchUsageDetached(agentId: string, agent: UsageAgent): Promise<SubscriptionUsage> {
    const gen = this.usageGeneration.get(agentId) ?? 0;
    const existing = this.inflightUsage.get(agent);
    if (existing && existing.generation === gen) {
      return existing.promise;
    }
    const promise = Promise.resolve()
      .then(() => this.usageReader(agent))
      .catch((err): SubscriptionUsage => ({
        agent,
        status: "error",
        windows: [],
        error: err instanceof Error ? err.message : String(err),
        queriedAt: this.now(),
      }))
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

  @mutates({
    description:
      "Read how much of the Claude Code / Codex / Antigravity subscription has been used (read-only: never signs in or refreshes tokens). Cached in cache.db (served immediately with detached background refresh when stale); refresh=true forces a live read.",
    idempotent: true,
    input: { agent_id: z.string().min(1), refresh: z.boolean().optional() },
    output: SubscriptionUsageResponseSchema,
  })
  async subscription_usage(agent_id: string, refresh: boolean | undefined, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    const agent = usageAgentOf(agent_id);
    if (!agent) return { agent_id, supported: false, cached: false, usage: null };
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
      const cached = this.cacheDb.getSubscriptionUsage<SubscriptionUsage>(agent_id);
      if (cached) {
        const ttlMs = cached.data.status === "ok" ? USAGE_TTL_MS : USAGE_NON_OK_TTL_MS;
        const ageMs = this.now() - Date.parse(cached.updatedAt);
        if (!Number.isFinite(ageMs) || ageMs >= ttlMs) {
          // Stale-while-revalidate: serve the latest device-cached snapshot immediately and refresh in the background.
          void this.fetchUsageDetached(agent_id, agent);
        }
        return { agent_id, supported: true, cached: true, usage: shape(cached.data) };
      }
    }
    const usage = await awaitWithSignal(this.fetchUsageDetached(agent_id, agent), ctx.signal);
    return { agent_id, supported: true, cached: false, usage: shape(usage) };
  }

  // ── Desktop integration (Antigravity native Sidecar & Codex local Go bridge) ─────────────────────────────────

  private async agyCommandForProbe(): Promise<string> {
    const cfg = this.stateDb.getAgentConfig("antigravity");
    if (cfg?.command?.trim()) return cfg.command.trim();
    const scan = await this.hub.scan(false).catch(() => []);
    const found = scan.find((e) => e.agent_id === "antigravity")?.program;
    return found?.trim() || "agy";
  }

  @query({
    description:
      "Inspect experimental desktop integration status for Antigravity (native Connect RPC + Sidecar plugin) or Codex (bundled Go codex-bridge + config.toml status).",
    input: { agent_id: z.string().min(1) },
    output: AgentDesktopIntegrationStatusSchema,
  })
  async get_desktop_integration_status(agent_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown(agent_id);
    if (agent_id === "antigravity") {
      const transport = this.hub.effectiveAgyTransport("antigravity") ?? "acp";
      const agyCommand = await this.agyCommandForProbe();
      const antigravity = await probeAgyNativeStatus({
        transport,
        agyCommand,
        env: this.hub.effectiveAgentEnv("antigravity"),
      });
      return { agent_id, antigravity, codex: null };
    }
    if (agent_id === "codex") {
      const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
      const codex = await this.hub.getCodexBridgeManager().getStatus({
        enabled,
        env: this.hub.effectiveAgentEnv("codex"),
      });
      return { agent_id, antigravity: null, codex };
    }
    return { agent_id, antigravity: null, codex: null };
  }

  @mutates({
    description:
      "Install or update the Antigravity Desktop Sidecar plugin (`agents-anywhere`) so Antigravity native mode can attach to a running Antigravity Desktop session.",
    idempotent: true,
    input: {},
    output: InstallAgySidecarResultSchema,
  })
  async install_agy_sidecar(ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown("antigravity");
    const transport = this.hub.effectiveAgyTransport("antigravity") ?? "acp";
    const agyCommand = await this.agyCommandForProbe();
    try {
      return await installAgySidecarPlugin({
        transport,
        agyCommand,
        env: this.hub.effectiveAgentEnv("antigravity"),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Install, update, or start the independent persistent background Codex Desktop Bridge service and configure ~/.codex/config.toml once with a reversible backup.",
    idempotent: true,
    input: {},
    output: InstallCodexBridgeResultSchema,
  })
  async install_codex_bridge(ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown("codex");
    const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
    try {
      return await this.hub.getCodexBridgeManager().installService({
        enabled,
        env: this.hub.effectiveAgentEnv("codex"),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Restore ~/.codex/config.toml from the saved backup, stop and uninstall the persistent background Codex Desktop Bridge service, and clean up its service files.",
    idempotent: true,
    input: {},
    output: UninstallCodexBridgeResultSchema,
  })
  async uninstall_codex_bridge(ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown("codex");
    const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
    try {
      return await this.hub.getCodexBridgeManager().uninstallService({
        enabled,
        env: this.hub.effectiveAgentEnv("codex"),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  @mutates({
    description:
      "Restore ~/.codex/config.toml from the saved backup and uninstall the Codex desktop bridge service (retained for backward compatibility).",
    idempotent: true,
    input: {},
    output: RestoreCodexDesktopConfigResultSchema,
  })
  async restore_codex_desktop_config(ctx: RpcContext) {
    this.assertAllowed(ctx);
    this.requireKnown("codex");
    const enabled = this.hub.effectiveCodexDesktopBridge("codex") === true;
    return this.hub.getCodexBridgeManager().restoreConfigAndUninstall({
      enabled,
      env: this.hub.effectiveAgentEnv("codex"),
    });
  }

  // ── Side questions ─────────────────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Ask a side question (`/btw`) about a session: the agent answers from the conversation so far, in a single reply and without changing anything. Claude Code and Codex answer in a one-off run of their own program (Claude Code uses no tools; Codex may only read the workspace), and MiniMax Code and Qwen Code with their own side question, also while a turn runs; other agents answer on a hidden copy of the session that is deleted afterwards, in their most restrictive mode and with every approval turned down, between turns only (`side_question_busy` otherwise). Nothing is added to the session and a turn in progress is not interrupted. Only for agents whose AgentInfo has side_question=true; each call costs at least one model request and may take up to 120s.",
    input: { session_id: z.string().min(1), question: z.string().min(1).max(SIDE_QUESTION_MAX_CHARS) },
    output: SideQuestionResponseSchema,
  })
  async side_question(session_id: string, question: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    return this.sideQuestions.ask(session_id, question, ctx.signal);
  }
}
