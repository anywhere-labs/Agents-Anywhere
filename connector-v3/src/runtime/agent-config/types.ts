/**
 * Canonical types and constants for the native first-party Agent Configuration Engine
 * (`connector-v3/src/runtime/agent-config/`).
 *
 * Zero external daemon, zero localhost proxy, zero third-party SQLite dependency:
 * every writable driver writes clean, direct HTTPS endpoints, filtered models,
 * custom display names, and reasoning efforts straight into each agent's real
 * native configuration files with atomic `0600` temp+rename I/O and immutable
 * first-takeover-only backups.
 */

export const PROVIDER_API_FORMATS = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
] as const;

export type ProviderApiFormat = (typeof PROVIDER_API_FORMATS)[number];

export const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const MODEL_VENDOR_IDS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "moonshot",
  "minimax",
  "qwen",
  "zhipu",
  "other",
] as const;

export type ModelVendorId = (typeof MODEL_VENDOR_IDS)[number];

export const AGENT_CONFIG_MODES = [
  "official_auth",
  "aa_profile",
  "custom_external",
  "external_proxy",
  "unconfigured",
] as const;

export type AgentConfigMode = (typeof AGENT_CONFIG_MODES)[number];

export function isValidApiFormat(raw: unknown): raw is ProviderApiFormat {
  return typeof raw === "string" && (PROVIDER_API_FORMATS as readonly string[]).includes(raw);
}

export function isValidReasoningEffort(raw: unknown): raw is ReasoningEffort {
  return typeof raw === "string" && (REASONING_EFFORTS as readonly string[]).includes(raw);
}

export function isValidModelVendor(raw: unknown): raw is ModelVendorId {
  return typeof raw === "string" && (MODEL_VENDOR_IDS as readonly string[]).includes(raw);
}

export interface AgentModelSpec {
  id: string;
  /** Optional clean display name (no provider suffixes or routing prefixes). */
  name?: string;
  /** Optional default reasoning / thinking effort. */
  reasoning?: ReasoningEffort | null;
  /** Optional explicit protocol override when applying a multi-protocol profile. */
  format?: ProviderApiFormat;
}

export interface ProfileEndpointInput {
  format: ProviderApiFormat;
  base_url: string;
  /** Optional endpoint-specific API key; falls back to `default_api_key` when omitted. */
  api_key?: string | null;
  enabled?: boolean;
}

export interface LocalProfileEndpointRecord {
  format: ProviderApiFormat;
  baseUrl: string;
  apiKey?: string;
  enabled: boolean;
}

export interface LocalProfileRecord {
  id: string;
  name: string;
  defaultApiKey: string;
  endpoints: LocalProfileEndpointRecord[];
  models: AgentModelSpec[];
  updatedAt: string;
}

export interface LocalProfileEndpointSummary {
  format: ProviderApiFormat;
  base_url: string;
  has_key: boolean;
  key_fingerprint: string | null;
  enabled: boolean;
}

/** Public summary returned by RPC & CLI (NEVER contains plaintext API keys). */
export interface LocalProfileSummary {
  id: string;
  name: string;
  has_key: boolean;
  key_fingerprint: string | null;
  key_preview: string | null;
  endpoints: LocalProfileEndpointSummary[];
  models: AgentModelSpec[];
  updated_at: string;
}

export interface UpsertLocalProfileInput {
  id?: string;
  name: string;
  /** Preserves existing key on edit when omitted/undefined; required when creating a new profile without endpoint keys. */
  default_api_key?: string | null;
  endpoints: ProfileEndpointInput[];
  models?: AgentModelSpec[];
}

export interface AgentConfigCapabilities {
  agentId: string;
  supportsModelConfig: boolean;
  canInspect: boolean;
  supportedFormats: readonly ProviderApiFormat[];
  defaultFormat: ProviderApiFormat | null;
  supportsMultiModel: boolean;
  requiresModel: boolean;
  /** True when this agent can natively store multiple protocol sections at once (e.g. Pi, OpenCode, Kilo, Kimi, Qwen). */
  supportsMultiProtocol: boolean;
}

export interface AgentConfigInspection {
  agent_id: string;
  supports_model_config: boolean;
  can_inspect: boolean;
  mode: AgentConfigMode;
  supported_formats: ProviderApiFormat[];
  default_format: ProviderApiFormat | null;
  supports_multi_model: boolean;
  requires_model: boolean;
  config_paths: string[];
  active_profile_id: string | null;
  active_profile_name: string | null;
  active_format: ProviderApiFormat | null;
  base_url: string | null;
  has_key: boolean;
  key_fingerprint: string | null;
  default_model: string | null;
  models: AgentModelSpec[];
  has_backup: boolean;
  backup_created_at: string | null;
  /** Populated when `mode === "external_proxy"` (e.g. leftover `http://127.0.0.1:3425`). */
  proxy_url: string | null;
  warning: string | null;
}

export interface AgentConfigApplyInput {
  /** Optional local profile id or name to resolve endpoints/models from. */
  profile_id?: string | null;
  /** Human-friendly display name written into agent provider labels. */
  profile_name?: string | null;
  /** Single-endpoint shortcut (merged with `endpoints` when provided). */
  base_url?: string | null;
  api_key?: string | null;
  api_format?: ProviderApiFormat | null;
  /** Multi-protocol endpoints (e.g. Tokens Anywhere or multi-protocol custom profile). */
  endpoints?: ProfileEndpointInput[] | null;
  /** Explicit model specs (id + optional clean display name + optional reasoning). */
  models?: AgentModelSpec[] | null;
  /** Optional default / primary model ID. */
  default_model?: string | null;
  /** Optional vendor filter (e.g. `["anthropic"]` or `["openai", "anthropic"]`). */
  vendors?: ModelVendorId[] | null;
  /** Optional explicit model ID allowlist (applied on top of profile/input models). */
  model_ids?: string[] | null;
  /** When true, filter dedicated agents to their native vendor(s) and pick the flagship model as default. */
  best_only?: boolean;
}

export interface AgentConfigFileChange {
  path: string;
  action: "create" | "update" | "delete" | "unchanged";
  changes: string[];
}

export interface AgentConfigDiffResult {
  agent_id: string;
  supports_model_config: boolean;
  would_change: boolean;
  files: AgentConfigFileChange[];
  resolved_format: ProviderApiFormat | null;
  resolved_base_url: string | null;
  resolved_default_model: string | null;
  resolved_models: AgentModelSpec[];
  will_create_backup: boolean;
  warning: string | null;
}

export interface AgentConfigApplyResult {
  agent_id: string;
  applied: boolean;
  backup_created: boolean;
  files_written: string[];
  inspection: AgentConfigInspection;
}

export interface AgentConfigRestoreResult {
  agent_id: string;
  restored: boolean;
  had_backup: boolean;
  files_restored: string[];
  inspection: AgentConfigInspection;
}

export interface ResolvedEndpointGroup {
  format: ProviderApiFormat;
  baseUrl: string;
  apiKey: string;
  models: AgentModelSpec[];
}

export interface ResolvedApplyPlan {
  profileId: string;
  profileName: string;
  primaryFormat: ProviderApiFormat;
  primaryBaseUrl: string;
  primaryApiKey: string;
  defaultModel?: string;
  models: AgentModelSpec[];
  /** Grouped endpoints for multi-protocol drivers (always contains at least 1 group matching primary). */
  groups: ResolvedEndpointGroup[];
}

/** First-takeover-only original snapshot stored at `<dataDir>/agent-config/backups/<agentId>.json`. */
export interface AgentConfigBackupRecord {
  version: 1;
  agentId: string;
  createdAt: string;
  priorMode: AgentConfigMode;
  /** Driver-specific pre-takeover field snapshot for lossless field-level restoration without clobbering later user edits. */
  driverData: Record<string, unknown>;
  /** Tracks which files existed before AA first wrote them so empty AA-created files can be removed on restore. */
  fileExisted: Record<string, boolean>;
}

export interface AgentManagedStateRecord {
  agentId: string;
  profileId: string;
  profileName: string;
  appliedAt: string;
  format: ProviderApiFormat;
  baseUrl: string;
  keyFingerprint: string | null;
  defaultModel: string | null;
  models: AgentModelSpec[];
  /** Provider keys created by AA inside multi-provider configs (e.g. `["aa-active"]` or `["aa-anthropic","aa-responses"]`). */
  managedProviderKeys?: string[];
  /** Active env keys written for env-backed agents like Copilot (`COPILOT_PROVIDER_*`). */
  launchEnv?: Record<string, string>;
}

export interface AgentConfigEnvOptions {
  dataDir: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  claudeDir?: string;
  codexHome?: string;
  geminiDir?: string;
  agyConfigPath?: string;
  piAgentDir?: string;
  ompAgentDir?: string;
  opencodeConfigPath?: string;
  kiloConfigPath?: string;
  kimiConfigPath?: string;
  qwenDir?: string;
  gooseConfigDir?: string;
  minimaxConfigPath?: string;
  copilotDir?: string;
  dshDir?: string;
  cursorDir?: string;
  workbuddyDir?: string;
  codebuddyDir?: string;
  qoderDir?: string;
  ampDir?: string;
  auggieDir?: string;
  /** Delay before sweeping Claude hot-unset empty-string tombstones (`0` for immediate clean writes in tests). */
  tombstoneMs?: number;
}

export type AgentConfigErrorCode =
  | "unsupported_agent"
  | "profile_not_found"
  | "invalid_config"
  | "io_error";

export class AgentConfigError extends Error {
  constructor(
    readonly code: AgentConfigErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AgentConfigError";
  }
}

export const AA_MANAGED_KEY = "aa-active";
export const AA_CODEX_PROVIDER_KEY = "aa";
export const AA_QWEN_API_KEY_ENV = "AA_QWEN_API_KEY";
export const AA_GOOSE_API_KEY_ENV = "AA_GOOSE_API_KEY";
export const AA_MANAGED_PROTOCOL_KEYS: Readonly<Record<ProviderApiFormat, string>> = {
  "anthropic-messages": "aa-anthropic",
  "openai-responses": "aa-responses",
  "openai-completions": "aa-chat",
  "google-generative-ai": "aa-gemini",
};
export const ALL_AA_MANAGED_KEYS = new Set<string>([
  AA_MANAGED_KEY,
  AA_CODEX_PROVIDER_KEY,
  ...Object.values(AA_MANAGED_PROTOCOL_KEYS),
]);
