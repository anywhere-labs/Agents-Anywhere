import { MeshCallError, z } from "meshcall";
import { AapError } from "@anywhere-labs/aap";

import { ProxySettingsSchema } from "../../common/proxy-schemas.js";
import type { AgentPlatform } from "../../runtime/agents/agent-catalog.js";
import { PROVIDER_API_FORMATS, REASONING_EFFORTS } from "../../runtime/agents/cc-switch.js";
import { AGENT_CONFIG_MODES, AgentConfigError, MODEL_VENDOR_IDS } from "../../runtime/agent-config/index.js";
import { CcSwitchError } from "../../runtime/agents/cc-switch.js";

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

// ── Shared RPC Error & Signal Helpers ────────────────────────────────────────────────────────────────────────────

export function platformOf(): AgentPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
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

export function invalid(message: string, reason: string): MeshCallError {
  return new MeshCallError("invalid_argument", message, { retryable: false, details: { reason } });
}

export function isAbsoluteOrHomeProgramPath(raw: string): boolean {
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
