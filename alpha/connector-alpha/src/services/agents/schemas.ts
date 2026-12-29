/**
 * Wire Zod schemas, shared option interfaces, error translators, and detached install runner
 * for `aa.v3.Agents`.
 *
 * Schema shapes MUST remain 100% wire-compatible with `generated/aa-v3-connector.meshcall.json`.
 */

import { execFile, spawn } from "node:child_process";

import { MeshCallError, z, type RpcContext } from "meshcall";
import { AapError } from "@anywhere-labs/aap";

import type { CallerIdentity } from "../../common/caller.js";
import { inheritedEnv } from "../../common/child-env.js";
import { compactEnv, type DetectedSystemProxy } from "../../common/network-proxy.js";
import { ProxySettingsSchema } from "../../common/proxy-schemas.js";
import type { PluginRuntimeBridge } from "../../plugin-host/bridge.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { StateDb } from "../../storage/state-db.js";
import {
  AGENT_CONFIG_MODES,
  AgentConfigError,
  MODEL_VENDOR_IDS,
  type AgentConfigEngine,
} from "../../runtime/agent-config/index.js";
import type {
  AgentAuthStatus,
  ReadAgentAuthStatusOptions,
  RunAgentSignOutOptions,
} from "../../runtime/agents/agent-auth.js";
import type { AgentPlatform, CatalogAgent } from "../../runtime/agents/agent-catalog.js";
import {
  wrapWindowsPowerShellCommand,
  type AgentUpdateInfo,
  type CheckAgentUpdateOptions,
} from "../../runtime/agents/agent-updater.js";
import {
  CcSwitchError,
  PROVIDER_API_FORMATS,
  REASONING_EFFORTS,
  type CcSwitchStore,
} from "../../runtime/agents/cc-switch.js";
import type {
  ManagedNpmInstallResult,
  RunManagedNpmInstallOptions,
} from "../../runtime/agents/managed-npm.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { SubscriptionUsage, UsageAgent } from "../../runtime/agents/subscription-usage.js";
import type { TelemetrySink } from "../../runtime/telemetry/telemetry-reporter.js";

// ── Schemas ──────────────────────────────────────────────────────────────────────────────────────────────────────

export const AgentProtocolSchema = z.enum(["acp", "aap"]);
export const AgentStatusSchema = z.enum(["disabled", "starting", "running", "error"]);
export const AgyAppDataDirSchema = z.enum(["antigravity-cli", "antigravity"]);
export const AgyTransportSchema = z.enum(["acp", "native"]);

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

export const LocalizedStringSchema = z
  .union([
    z.string(),
    z.object({
      default: z.string(),
      i18n: z.record(z.string(), z.string()).optional(),
    }),
  ])
  .meta({ id: "LocalizedString" });

export const AgentMarkShapeSchema = z.union([
  z.string(),
  z.object({
    d: z.string(),
    evenOdd: z.literal(true).optional(),
    stroke: z.number().optional(),
    opacity: z.number().optional(),
  }),
]);

export const AgentMarkSchema = z
  .object({
    viewBox: z.string(),
    shapes: z.array(AgentMarkShapeSchema),
  })
  .meta({ id: "AgentMark" });

export const AgentCapabilitiesSummarySchema = z
  .object({
    supports_config: z.boolean().optional(),
    supports_settings: z.boolean().optional(),
    supports_actions: z.boolean().optional(),
    supports_usage: z.boolean().optional(),
  })
  .meta({ id: "AgentCapabilitiesSummary" });

export const PluginHostStatusSchema = z
  .object({
    state: z.string(),
    safe_mode: z.boolean(),
    last_error: z.string().nullable(),
  })
  .meta({ id: "PluginHostStatus" });

export const PluginSettingOptionSchema = z
  .object({
    value: z.string(),
    label: LocalizedStringSchema,
  })
  .meta({ id: "PluginSettingOption" });

export const PluginSettingFieldSchema = z
  .object({
    key: z.string(),
    type: z.enum(["boolean", "select", "text", "secret"]),
    label: LocalizedStringSchema,
    description: LocalizedStringSchema.optional(),
    defaultValue: z.union([z.string(), z.boolean()]).nullable().optional(),
    options: z.array(PluginSettingOptionSchema).optional(),
    confirmPrompt: LocalizedStringSchema.optional(),
    restartRequired: z.boolean().optional(),
    activation: z.enum(["applied", "unchanged", "next-session", "restart"]).optional(),
    platforms: z.array(z.enum(["macos", "linux", "windows"])).optional(),
  })
  .meta({ id: "PluginSettingField" });

export const PluginActionDescriptorSchema = z
  .object({
    id: z.string(),
    label: LocalizedStringSchema,
    description: LocalizedStringSchema.optional(),
    destructive: z.boolean().optional(),
    confirmPrompt: LocalizedStringSchema.optional(),
    platforms: z.array(z.enum(["macos", "linux", "windows"])).optional(),
  })
  .meta({ id: "PluginActionDescriptor" });

export const PluginStatusRowSchema = z
  .object({
    key: z.string(),
    label: LocalizedStringSchema,
    value: LocalizedStringSchema,
    tone: z.enum(["neutral", "ok", "warn", "error"]).optional(),
  })
  .meta({ id: "PluginStatusRow" });

export const PluginAddonStatusSchema = z
  .object({
    summary: LocalizedStringSchema.optional(),
    rows: z.array(PluginStatusRowSchema),
    actions: z.array(PluginActionDescriptorSchema).optional(),
  })
  .meta({ id: "PluginAddonStatus" });

export const PluginActionResultSchema = z
  .object({
    ok: z.boolean(),
    message: LocalizedStringSchema.optional(),
    status: PluginAddonStatusSchema.optional(),
    restart_required: z.boolean().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: "PluginActionResult" });

export const AgentIconEntrySchema = z
  .object({
    icon_hash: z.string(),
    mark: AgentMarkSchema,
  })
  .meta({ id: "AgentIconEntry" });

export const GetAgentIconsResponseSchema = z
  .object({
    icons: z.record(z.string(), AgentIconEntrySchema),
  })
  .meta({ id: "GetAgentIconsResponse" });

export const AgentPluginSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    version: z.string(),
    source: z.enum(["builtin", "user"]),
    enabled: z.boolean(),
    status: z.enum(["loaded", "disabled", "error"]),
    error: z.string().nullable().optional(),
  })
  .meta({ id: "AgentPluginSummary" });

export const ListPluginsResponseSchema = z
  .object({
    plugins: z.array(AgentPluginSummarySchema),
    plugin_host: PluginHostStatusSchema,
  })
  .meta({ id: "ListPluginsResponse" });

export const PluginMutationResponseSchema = z
  .object({
    plugin: AgentPluginSummarySchema,
  })
  .meta({ id: "PluginMutationResponse" });

export const UninstallPluginResponseSchema = z
  .object({
    removed: z.boolean(),
  })
  .meta({ id: "UninstallPluginResponse" });

export const ExitSafeModeResponseSchema = z
  .object({
    plugin_host: PluginHostStatusSchema,
  })
  .meta({ id: "ExitSafeModeResponse" });

export const PluginSettingStatusSchema = z
  .object({
    saved: z.boolean(),
    status: z.enum(["not-running", "applied", "unchanged", "next-session", "restart", "failed", "unknown"]),
    effective_value: z.union([z.string(), z.boolean()]).nullable().optional(),
    retryable: z.boolean().optional(),
  })
  .meta({ id: "PluginSettingStatus" });

export const AgentSettingsSchema = z
  .object({
    agent_id: z.string(),
    kind: z.enum(["builtin", "custom"]),
    name: z.string(),
    protocol: AgentProtocolSchema,
    enabled: z.boolean(),
    command: z.string().nullable(),
    args: z.array(z.string()).nullable(),
    supports_args: z.boolean(),
    base_args: z.array(z.string()),
    env_keys: z.array(z.string()),
    scratch_dirs: z.array(z.string()),
    default_scratch_dirs: z.array(z.string()),
    agy_app_data_dir: AgyAppDataDirSchema.nullable(),
    agy_transport: AgyTransportSchema.optional(),
    codex_desktop_bridge: z.boolean().optional(),
    auto_title: z.boolean().optional(),
    proxy: ProxySettingsSchema.optional(),
    settings_schema: z.array(PluginSettingFieldSchema).optional(),
    settings_values: z.record(z.string(), z.unknown()).optional(),
    settings_status: z.record(z.string(), PluginSettingStatusSchema).optional(),
    configured_secret_keys: z.array(z.string()).optional(),
    actions: z.array(PluginActionDescriptorSchema).optional(),
    addon_status: PluginAddonStatusSchema.nullable().optional(),
    updated_at: z.string().nullable(),
  })
  .meta({ id: "AgentSettings" });

export const AgentInstallMethodSchema = z
  .object({
    id: z.enum(["script", "npm", "brew", "winget", "uv"]),
    command: z.string(),
    needs: z.string().nullable(),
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
    stage: AgentInstallJobStageSchema.optional(),
    progress: z.number().int().min(0).max(100).nullable().optional(),
    detail: z.string().nullable().optional(),
    started_at: z.string(),
    ended_at: z.string().nullable().optional(),
    exit_code: z.number().int().nullable().optional(),
    error: z.string().nullable().optional(),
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
    missing: z.string().nullable(),
    version: z.string().nullable(),
    website: z.string().nullable(),
    login: z.array(z.string()).nullable(),
    install_methods: z.array(AgentInstallMethodSchema),
    install_job: AgentInstallJobSchema.optional(),
    customized: z.boolean(),
    can_sign_out: z.boolean(),
    scratch_dirs: z.array(z.string()),
    default_scratch_dirs: z.array(z.string()),
    agy_app_data_dir: AgyAppDataDirSchema.nullable(),
    agy_transport: AgyTransportSchema.optional(),
    codex_desktop_bridge: z.boolean().optional(),
    auto_title: z.boolean().optional(),
    usage_supported: z.boolean(),
    cc_switch_supported: z.boolean(),
    icon_hash: z.string().optional(),
    capabilities: AgentCapabilitiesSummarySchema.optional(),
  })
  .meta({ id: "AgentInfo" });

export const AgentsListResponseSchema = z
  .object({
    agents: z.array(AgentInfoSchema),
    plugin_host: PluginHostStatusSchema.optional(),
  })
  .meta({ id: "AgentsListResponse" });

export const AgentsEventSchema = z
  .object({
    type: z.enum(["snapshot", "upsert"]),
    agents: z.array(AgentInfoSchema).optional(),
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
    outcome: UpdateAgentOutcomeSchema.optional(),
    installed: z.boolean().optional(),
    exit_code: z.number().int().nullable(),
    error: z.string().nullable(),
    output: z.string(),
    previous_version: z.string().nullable(),
    version: z.string().nullable(),
    restarted: z.boolean(),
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
    has_key: z.boolean(),
    official: z.boolean(),
    current: z.boolean(),
    website: z.string().nullable(),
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
    supported: z.boolean(),
    available: z.boolean(),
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

// ── Options & shared helpers ─────────────────────────────────────────────────────────────────────────────────────

export interface InstallRunResult {
  exitCode: number | null;
  output: string;
  error?: string;
}

export type InstallRunner = (
  command: string,
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onOutput?: (outputTail: string) => void },
) => Promise<InstallRunResult>;

export interface AgentsServiceOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  /** Connector data directory where `<dataDir>/plugins/` resides (defaults to `path.dirname(stateDb.dbPath)`). */
  dataDir?: string;
  /** Optional legacy catalog argument retained for unit test compatibility; production reads from `PluginRuntimeBridge`. */
  catalog?: readonly CatalogAgent[];
  /** Unified Plugin Host bridge (defaults to `hub.pluginBridge`). */
  pluginBridge?: PluginRuntimeBridge;
  agentConfig?: AgentConfigEngine;
  ccSwitch?: CcSwitchStore;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
  installRunner?: InstallRunner;
  managedNpmRunner?: (options: RunManagedNpmInstallOptions) => Promise<ManagedNpmInstallResult>;
  updateChecker?: (options: CheckAgentUpdateOptions) => Promise<AgentUpdateInfo>;
  detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  usageReader?: (agent: UsageAgent) => Promise<SubscriptionUsage>;
  authStatusReader?: (options: ReadAgentAuthStatusOptions) => Promise<AgentAuthStatus>;
  signOutRunner?: (options: RunAgentSignOutOptions) => Promise<{ message: string | null }>;
  platform?: AgentPlatform;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  windowsUpdateSettleMs?: number;
  windowsUpdateRetryDelayMs?: number;
  telemetry?: TelemetrySink;
}

export const INSTALL_TIMEOUT_MS = 30 * 60_000;
export const INSTALL_OUTPUT_THROTTLE_MS = 350;
export const KEPT_OUTPUT = 8 * 1024;
export const USAGE_TTL_MS = 10 * 60_000;
export const USAGE_NON_OK_TTL_MS = 60_000;
export const MAX_AGENTS_WATCH_QUEUE = 512;

export function platformOf(): AgentPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

export function invalid(message: string, reason: string): MeshCallError {
  return new MeshCallError("invalid_argument", message, { retryable: false, details: { reason } });
}

export function toMeshError(err: unknown): MeshCallError {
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
    const detailReason =
      err.details && typeof err.details.reason === "string" ? err.details.reason : undefined;
    if (detailReason === "sign_out_unsupported" || detailReason === "program_not_found") {
      return new MeshCallError("failed_precondition", err.message, {
        retryable: false,
        details: { reason: detailReason },
      });
    }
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
    return new MeshCallError(code, err.message, {
      retryable: err.retryable,
      details: { reason: detailReason ?? err.code },
    });
  }
  return new MeshCallError("internal", err instanceof Error ? err.message : String(err), { retryable: false });
}

export function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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
      },
    );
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

export const AgentConfigApplyInputFields = {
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
};
