// Agents Anywhere v3 unified TypeScript types:
// - contracts/aa-v3/1.0/control.schema.json
// - contracts/aa-v3/1.0/pairing.schema.json
// - connector-v3/src/core/timeline.ts & rpc/*.ts
// - server-v3/aa_control/core/models.py (auth, drive, assistant, mcp)

import type { SessionLayout } from "@/lib/generated/device"

export type ID = string

export interface CapabilityStateView {
  supported: boolean
  available: boolean
  reason?: string
}

export interface SessionCapabilitiesView {
  send: CapabilityStateView
  steer: CapabilityStateView
  queue: CapabilityStateView
  interrupt: CapabilityStateView
  rename: CapabilityStateView
  delete: CapabilityStateView
  fork: CapabilityStateView
  rewind: CapabilityStateView
  set_selections: CapabilityStateView
  run_command: CapabilityStateView
  input_image: CapabilityStateView
  input_audio: CapabilityStateView
  input_file: CapabilityStateView
  [key: string]: CapabilityStateView | undefined
}

export interface CommandDescriptorView {
  id: string
  name: string
  description?: string
  execution?: "turn" | "action"
  disabled?: boolean
  args?: { mode?: "none" | "optional" | "required"; placeholder?: string }
}

export interface SelectChoiceView {
  value: string
  label: string
  description?: string
}

export type FormFieldInputView =
  | { type: "text"; placeholder?: string; secret?: boolean; default_value?: string }
  | { type: "single_select"; options: SelectChoiceView[]; allow_custom?: boolean }
  | { type: "multi_select"; options: SelectChoiceView[]; allow_custom?: boolean }

export interface FormFieldView {
  id: string
  label: string
  description?: string
  required?: boolean
  input: FormFieldInputView
}

export type InteractionToneView = "default" | "accent" | "success" | "warning" | "danger"

export type InteractionActionView =
  | { id: string; kind: "button"; label: string; tone?: InteractionToneView; confirm?: string }
  | {
      id: string
      kind: "text_input"
      label: string
      placeholder?: string
      initial_value?: string
      submit_label?: string
      multiline?: boolean
    }
  | { id: string; kind: "form"; label: string; fields: FormFieldView[]; submit_label?: string }
  | { id: string; kind: "open_url"; label: string; url: string; confirm_label?: string }

export interface SlotSummaryView {
  id: string
  kind: "timeline" | "document" | "checklist" | "log"
  role: string
  title: string
  status: "ready" | "running" | "waiting_interaction" | "completed" | "failed" | "cancelled"
  summary?: string
  parent_turn_id?: string
  parent_item_id?: string
  updated_at: string
}
export type Instant = string

export type DeviceMode = "normal" | "encrypted"
export type DevicePlatform = "macos" | "linux" | "windows"
export type ClientPlatform = "ios" | "android" | "desktop" | "web"
export type PresenceState = "online" | "offline"
export type SessionState = "idle" | "running" | "error" | "disconnected" | "waiting"
export type DeviceResultStatus = "ok" | "offline" | "timeout" | "error" | "encrypted"
export type AuthMode = "local" | "oidc"
export type McpScope = "devices:read" | "sessions:read" | "sessions:write" | "approvals:answer"

// ---------------------------------------------------------------------------
// Auth & Control HTTP
// ---------------------------------------------------------------------------

export type EntitlementValue = string | number | boolean

export interface OidcPublicConfig {
  issuer: string
  client_id: string | null
  scopes: string
  authorization_endpoint: string | null
  token_endpoint: string | null
  userinfo_endpoint: string | null
  jwks_uri: string | null
  end_session_endpoint: string | null
}

export interface AuthConfigResponse {
  auth_mode: AuthMode
  channel?: "release" | "alpha"
  needs_bootstrap: boolean
  registration_open: boolean
  oauth_enabled: boolean
  oauth_provider_label: string | null
  oidc: OidcPublicConfig | null
  web_origin?: string | null
  terms_url?: string | null
  privacy_url?: string | null
  server_time: string
}

export interface UserView {
  id: string
  email: string | null
  display_name: string
  avatar?: string | null
  role: string
  created_at: string
  plan: string | null
  entitlements: Record<string, EntitlementValue>
  active_context: Record<string, unknown> | null
}

export interface AuthTokenResponse {
  user: UserView
  access_token: string
  refresh_token: string
  expires_in: number
  client_id: string
}

export interface RouterTokenEntry {
  router_id: string
  router_url: string
  token: string
  token_id: string
  expires_at: string
}

export interface ClientRouterTokenResponse {
  principal: string
  tokens: RouterTokenEntry[]
}

export interface RegisterDeviceResponse {
  device: DeviceRecord
  device_secret: string
  notice: string
}

/** `POST /devices/router-token` (server-v3 `DeviceRouterTokenResponse`). */
export interface DeviceRouterTokenResponse {
  device_id: string
  principal: string
  tokens: RouterTokenEntry[]
}

/** `aa.v3.Control/presence` client-stream item (server-v3 `PresenceReport`). */
export interface PresenceReport {
  device_id: string
  platform: DevicePlatform
  connector_version: string
  mode_hint: DeviceMode
  sent_at: Instant
  summary?: NormalDeviceSummary | null
  e2e_public_key_hint?: string | null
}

// ---------------------------------------------------------------------------
// Control Plane RPC (aa.v3.Control)
// ---------------------------------------------------------------------------

export interface DeviceError {
  code: string
  message: string
}

export interface NormalDeviceSummary {
  runtimes: string[]
  active_sessions: number
  pending_approvals: number
}

export type DeviceOwnership = "owned" | "shared"
export type ShareRole = "collaborator"
export type ShareStatus = "active" | "revoked"

export interface DeviceRecord {
  orches_cli_installed?: boolean | null
  id: string
  name: string
  color?: string | null
  platform: DevicePlatform
  connector_version: string
  mode_hint: DeviceMode
  presence: PresenceState
  created_at: string
  last_seen_at: string
  summary?: NormalDeviceSummary | null
  e2e_public_key_hint?: string | null
  /** True when this device is the local machine running Desktop's Connector (always local tunnel, zero pairing). */
  is_local?: boolean
  /** True when this device is connected over LAN/VPN (direct LAN peer or 1-hop jump peer). */
  is_lan?: boolean
  /** True when this local-direct device is reached via an owned cloud host (1-hop cloud account relay). */
  lan_via_cloud?: boolean
  /** Active LAN/VPN endpoint (`host:port`) when connected over LAN. */
  lan_endpoint?: string | null
  /** Endpoint kind (`"lan" | "vpn" | "mdns" | "custom"`). */
  lan_endpoint_kind?: "lan" | "vpn" | "mdns" | "custom" | null
  /** Jump host device id when reached via a 1-hop jump relay. */
  lan_relay_host_id?: string | null
  /** Jump host display name when reached via a 1-hop jump relay. */
  lan_relay_host_name?: string | null
  /** Whether the local host permits relaying this LAN peer to connected LAN clients. */
  lan_allow_relay?: boolean
  /** Pinned endpoint (`host:port`) if user fixed a specific LAN/VPN address. */
  lan_pinned_endpoint?: string | null
  /** Optional cloud device id reported by `/lan/hello` for anti-detour deduplication. */
  lan_cloud_device_id?: string | null
  ownership?: DeviceOwnership | null
  share_id?: string | null
  share_role?: ShareRole | null
  shared_at?: string | null
  owner_user_id?: string | null
  owner_display_name?: string | null
}

export function isSharedDevice(device?: Pick<DeviceRecord, "ownership"> | null): boolean {
  return device?.ownership === "shared"
}

export function isLanDevice(device?: Pick<DeviceRecord, "is_lan"> | null): boolean {
  return Boolean(device?.is_lan)
}

export function isLanRelayedDevice(device?: Pick<DeviceRecord, "is_lan" | "lan_relay_host_name"> | null): boolean {
  return Boolean(device?.is_lan && device?.lan_relay_host_name)
}

export function isCloudRelayedLanDevice(device?: Pick<DeviceRecord, "is_lan" | "lan_via_cloud"> | null): boolean {
  return Boolean(device?.is_lan && device?.lan_via_cloud)
}

export interface DeviceShareMemberView {
  share_id: string
  device_id: string
  guest_user_id: string
  guest_email?: string | null
  guest_display_name: string
  guest_avatar?: string | null
  role: ShareRole
  status: ShareStatus
  created_at: string
  /** Optional for backward compatibility with older `server-v3` instances. */
  connected?: boolean
  active_connections?: number
}

export interface DeviceShareInviteView {
  invite_id: string
  device_id: string
  invitee_email?: string | null
  role: ShareRole
  max_uses: number
  use_count: number
  expires_at: string
  created_at: string
}

export interface DeviceSharesListResponse {
  device_id: string
  shares: DeviceShareMemberView[]
  invites: DeviceShareInviteView[]
}

export interface CreateShareInviteRequest {
  invitee_email?: string | null
  expires_in_hours?: number
  max_uses?: number
}

export interface CreateShareInviteResponse {
  invite: DeviceShareInviteView
  token: string
  share_url: string
}

export interface ShareInvitePreviewResponse {
  invite_id: string
  device_id: string
  device_name: string
  device_platform: DevicePlatform
  device_mode_hint: DeviceMode
  device_presence: PresenceState
  owner_display_name: string
  invitee_email?: string | null
  role: ShareRole
  expires_at: string
  requires_host_pairing: boolean
  already_accepted: boolean
}

export interface AcceptShareInviteResponse {
  share: DeviceShareMemberView
  device: DeviceRecord
  requires_host_pairing: boolean
}

export interface RevokeShareResponse {
  ok: boolean
  revoked_tunnels: number
  device_notified: boolean
}

export type WatchDevicesEvent =
  | { type: "snapshot"; devices: DeviceRecord[] }
  | { type: "upsert"; device: DeviceRecord }
  | { type: "remove"; device_id: string }

export interface OpenTunnelResponse {
  router_url: string
  credential: string
  tunnel_id: string
  expires_at: string
  mode: DeviceMode
}

export type PushEventType =
  | "started"
  | "progress"
  | "approval"
  | "question"
  | "activity"
  | "error"
  | "interrupted"

export interface PendingInteractionSummary {
  id: string
  role: string
  blocking: boolean
  title: string
  created_at: string
}

export interface PushPreferencesView {
  notify_shared_activity: boolean
  notify_on_approval?: boolean
  notify_on_question?: boolean
  notify_on_complete?: boolean
  notify_on_error?: boolean
  notify_sound?: boolean
}

export interface PutPushPreferencesRequest {
  notify_shared_activity?: boolean
  notify_on_approval?: boolean
  notify_on_question?: boolean
  notify_on_complete?: boolean
  notify_on_error?: boolean
  notify_sound?: boolean
}

export interface SessionSummary {
  id: string
  title: string
  agent: string
  device_id: string
  cwd: string
  state: SessionState
  unread: boolean
  pinned: boolean
  /** True when hidden by the user (unified Hide; recoverable in Device Settings). */
  archived?: boolean
  /** True when internally suppressed by the connector (never shown in lists or restore views). */
  hidden?: boolean
  /** The side panel layout saved with this conversation on the device (null when none was saved). */
  layout?: SessionLayout | null
  sort_key?: string
  /** Role of the caller who last sent/interacted on this session (additive from Connector `aa/last_actor_role`). */
  last_actor_role?: "owner" | "collaborator" | null
  /** Account user id of the caller who last sent/interacted on this session (`aa/last_actor_user_id`). */
  last_actor_user_id?: string | null
  /** Set when the session's latest active turn was manually interrupted (`aa/last_interrupted_at`). */
  last_interrupted_at?: string | null
  /** Parent composite session ID when this session was forked from another session on the same device. */
  forked_from?: string | null
  /** Unresolved live interactions (`aa/pending_interactions`) emitted by Connector v3 for approval & question alerts. */
  pending_interactions?: PendingInteractionSummary[]
  updated_at: Instant
}

export interface ProjectRecordView {
  id: string
  cwd: string
  name: string
  pinned: boolean
  sort_key: string
  archived: boolean
  /** True when explicitly added, edited, pinned or reordered by the user (rather than auto-discovered). */
  manual?: boolean
  created_at: Instant
  updated_at: Instant
}

export interface SessionListPayload {
  sessions: SessionSummary[]
  projects: string[]
}

export interface DeviceSessionResult {
  device_id: string
  status: DeviceResultStatus
  value?: SessionListPayload | null
  error?: DeviceError | null
}

// ---------------------------------------------------------------------------
// E2EE Pairing & Client Trust (contracts/aa-v3/1.0/pairing.schema.json)
// ---------------------------------------------------------------------------

export type TrustTier = "verified_app" | "web_browser"
export type LockBadge = "green" | "grey"

export type PairingErrorCode =
  | "invalid_pairing_uri"
  | "invalid_pairing_code"
  | "pairing_expired"
  | "pairing_used"
  | "pairing_rejected"
  | "pairing_in_progress"
  | "pairing_rate_limited"
  | "pairing_invalidated"
  | "e2e_handshake_failed"
  | "device_pub_mismatch"
  | "e2e_required_locally"
  | "e2e_not_paired"
  | "tunnel_revoked"
  | "device_offline"

export type SasPairingStatus =
  | "awaiting_allow"
  | "pending_reveal"
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "expired"
  | "invalidated"

export interface SasPairingRequest {
  pairingId: string
  deviceId: string
  status: SasPairingStatus
  expiresAt: Instant
}

export interface SasPairingChallenge {
  pairingId: string
  deviceId: string
  devicePub: string
  sasCode: string
  fingerprint: string
  expiresAt: Instant
}

export interface SasPairingPollResult {
  pairing_id: string
  status: SasPairingStatus
  expires_at: Instant
  /** Populated once host allows key exchange and client completes Commit-Reveal. */
  challenge?: SasPairingChallenge
}

export interface DeviceAuthPreview {
  user_code: string
  access_level: "device" | "full"
  client_label?: string | null
  platform?: string | null
  expires_at: Instant
  status: "pending" | "claimed" | "expired"
}

export interface DeviceAuthClaimResponse {
  ok: true
  access_level: "device" | "full"
}

export type MobileLoginStatus =
  | "pending_scan"
  | "pending_web_confirm"
  | "approved"
  | "rejected"
  | "consumed"
  | "expired"

export interface MobileLoginQrCreateResponse {
  user_id: string
  user_email?: string | null
  display_name: string
  login_token: string
  expires_at: Instant
  expires_in: number
  server_time: Instant
}

export interface MobileLoginStatusResponse {
  status: MobileLoginStatus
  user_id: string
  device_name?: string | null
  client_platform?: ClientPlatform | null
  expires_at: Instant
  requested_at?: Instant | null
  approved_at?: Instant | null
  server_time: Instant
}

export interface MobileLoginQrPayload {
  type: "agents-anywhere.mobile-login"
  version: 3
  serverUrl: string
  userId: string
  userLabel: string
  loginToken: string
  expiresAt: string
}

export interface PairingPayload {
  v: 1
  instance_id: string
  device_pub: string
  pairing_id: string
  psk: string
  expires_at: Instant
}

export interface ClientDeviceTrustRecord {
  device_id: string
  device_pub: string
  require_e2ee: true
  trust_tier: TrustTier
  paired_at: Instant
  device_name_hint?: string
}

export interface PairedClientEntry {
  client_pub: string
  label: string
  platform: "ios" | "android" | "desktop" | "web" | "cli"
  paired_at: Instant
  last_seen_at?: Instant
  role?: "owner" | "collaborator"
  share_id?: string | null
  user_id?: string | null
  user_display_name?: string | null
}

// ---------------------------------------------------------------------------
// Device Timeline & Session RPC (aa.v3.Sessions / Device / Terminals)
// ---------------------------------------------------------------------------

export type AgentKind = "codex" | "claude" | "dsh" | "workbuddy" | (string & {})
export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other"
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed"
export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always"

export type ConfigTone = "default" | "accent" | "success" | "warning" | "danger"

export interface ConfigOptionChoice {
  value: string
  name: string
  short_label?: string
  description?: string
  group?: string
  tone?: ConfigTone
  badges?: string[]
}

export interface ConfigOption {
  id: string
  name: string
  description?: string
  category?: "mode" | "model" | "thought_level" | "model_config" | (string & {})
  kind?: "single" | "multi" | "toggle"
  placement?: "primary" | "overflow"
  tone?: ConfigTone
  disabled?: boolean
  disabled_reason?: string
  current: string
  values?: string[]
  options: ConfigOptionChoice[]
}

/** A way to sign in the device offers. `agent`: the agent does it when asked to; `terminal`: in a terminal. */
export interface SignInMethod {
  id: string
  name: string
  description?: string
  kind: "agent" | "terminal"
  authKind?: "oauth_url" | "device_code" | "api_key" | "external_cli"
  fields?: FormFieldView[]
}

/**
 * aa.v3.Device/agents: an agent on the device with its settings (connector-v3 README › Agent 管理). A disabled agent
 * is not offered for new conversations; settings apply to agent processes started afterwards. Environment values never
 * leave the device: only their names come back.
 */
export interface AgentEntry {
  id: string
  name: string
  builtin: boolean
  enabled: boolean
  command: string
  args: string[]
  env_keys: string[]
  customized: boolean
  /** Known ways to sign in to it (the agent names its own once it was started). */
  sign_in?: SignInMethod[]
  /** Its processes: one shared by all of its conversations, or two while its settings change. */
  running: number
  /** Conversations of this agent with a turn running now. */
  busy: number
  /**
   * Agents Anywhere's approvals turned on: only for agents that ask no one before they act and to which AA can add
   * that (Pi). Absent for every other agent.
   */
  approvals?: boolean
  /** Minutes a conversation's agent may sit idle before it is closed (its next message restores it); 0: never. */
  idle_close_minutes?: number
  /** Conversations (and the one started for a new conversation) open in its processes. */
  sessions?: number
  /** Added by the user: it can be renamed and removed. */
  custom?: true
  /** It can be started on the device (absent: a Connector that lists installed agents only). */
  installed?: boolean
  /** Its own program, where it was found, or where the user said it is (`program_set`). */
  program?: string
  program_set?: boolean
  /** Its own program is there, but not this one, which starts it (`npx`). */
  missing?: string
  website?: string
  install?: AgentInstall
  /**
   * Agents with managed model providers (11 built-in agents): whether provider switching is supported
   * on the device, and the currently selected provider if any.
   */
  cc_switch?: { available: boolean; provider?: { id: string; name?: string } }
  /** Its subscription's usage can be read (`subscription_usage`). */
  usage?: boolean
  /** True when the agent supports non-interactive sign-out on this device. */
  can_sign_out?: boolean
  /** v3 lifecycle state from `aa.v3.Agents/list`. */
  status?: "disabled" | "starting" | "running" | "error"
  sleeping?: boolean
  restart_required?: boolean
  last_error?: string | null
  protocol?: "acp" | "aap"
  version?: string | null
  provider_id?: string | null
  /** Explicit launch command override from `aa.v3.Agents/get_settings` (`null` = Connector default). */
  command_override?: string | null
  /** Effective temporary conversation subdirectories configured for this agent on the device. */
  scratch_dirs?: string[]
  /** Built-in default temporary conversation subdirectories (`[]` for custom agents). */
  default_scratch_dirs?: string[]
  /** Antigravity only: app data directory for newly created conversations (`null` for other agents). */
  agy_app_data_dir?: AgyAppDataDir | null
  /** Antigravity only: transport mode (`"acp"` default vs experimental `"native"`). */
  agy_transport?: AgyTransport
  /** Codex only: experimental local Go desktop bridge integration. */
  codex_desktop_bridge?: boolean
  /** Absent when the agent has no configurable title generator. */
  auto_title?: boolean
  /** Hash of the agent's compiled monochrome vector icon (fetched on demand via `get_agent_icons`). */
  icon_hash?: string
  /** Dynamic capabilities reported by the agent plugin manifest. */
  capabilities?: {
    supports_config?: boolean
    supports_settings?: boolean
    supports_actions?: boolean
    supports_usage?: boolean
  }
}

export interface PluginHostStatus {
  state: string
  safe_mode: boolean
  last_error: string | null
}

export interface AgentPluginSummary {
  id: string
  name: string
  version: string
  source: "builtin" | "user"
  enabled: boolean
  status: "loaded" | "disabled" | "error"
  error?: string | null
}

export type AgyAppDataDir = "antigravity-cli" | "antigravity"
export type AgyTransport = "acp" | "native"

export type ProviderApiFormat =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses"
  | "google-generative-ai"

export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export type ProfileModelMode = "manual" | "auto"

export interface ProviderModelSpec {
  id: string
  name?: string
  reasoning?: ReasoningEffort | null
}

export interface ProfileEndpointConfig {
  format: ProviderApiFormat
  base_url: string
  api_key?: string | null
  has_key?: boolean
}

export interface ProfileModelEntry {
  id: string
  name?: string
  formats?: ProviderApiFormat[]
  reasoning?: ReasoningEffort | null
  enabled: boolean
  source?: "auto" | "manual"
}

export interface AppliedBindingSummary {
  name: string
  base_url: string
  key_fingerprint: string
  format: ProviderApiFormat
  models: string[]
  model_names?: Record<string, string>
  model_reasoning?: Record<string, ReasoningEffort>
}

export interface ProviderBindingInfo {
  agent_id: string
  local_provider_id: string
  source_provider_id: string
  source_format: ProviderApiFormat
  applied_hash: string
  applied_summary: AppliedBindingSummary
  applied_at: string
  is_current: boolean
}

export interface ProviderBindingAgentState {
  agent_id: string
  installed: boolean
  current_provider_id: string | null
  proxy_active: boolean
  capabilities: ProviderCapabilities
}

export interface DeviceProviderBindings {
  bindings: ProviderBindingInfo[]
  agents: ProviderBindingAgentState[]
}

export interface ProviderCapabilities {
  supported_formats: ProviderApiFormat[]
  default_format: ProviderApiFormat
  supports_multi_model: boolean
  requires_model: boolean
  /** True when CC Switch Desktop natively recognizes this agent's `app_type` in `~/.cc-switch/cc-switch.db`. */
  cc_switch_compatible: boolean
}

/**
 * Canonical provider shape shared across local agent providers and account-level synced providers.
 */
export interface CanonicalProviderSpec {
  name: string
  base_url: string
  api_format: ProviderApiFormat
  model?: string
  models?: string[]
}

/** A model provider kept on a device (CC Switch compatible store). Its key never leaves the device. */
export interface ModelProvider {
  id: string
  name: string
  /** Absent for the agent's own sign-in (CC Switch's official providers), which cannot be chosen. */
  base_url?: string
  api_format?: ProviderApiFormat
  model?: string
  models?: string[]
  model_specs?: ProviderModelSpec[]
  has_key: boolean
  official: boolean
  /** Active on this device: the agent's own native configuration (or launch env) uses it. */
  current: boolean
  website?: string
  source_provider_id?: string | null
  source_format?: ProviderApiFormat | null
  applied_hash?: string | null
  applied_summary?: AppliedBindingSummary | null
  applied_at?: string | null
}

export interface ProviderList {
  app: string
  /** Provider database exists on the device. */
  available: boolean
  /** True when CC Switch local proxy takeover is actively managing this agent. */
  proxy_active?: boolean
  providers: ModelProvider[]
  /** The provider the agent answers through on the device; absent: its own configuration. */
  selected?: string
  /** Per-agent provider capabilities reported by the device (`null`/`undefined` on older connectors). */
  capabilities?: ProviderCapabilities | null
}

export interface ProviderInput {
  id: string
  /** The provider to change; absent: add one. */
  provider_id?: string
  name: string
  base_url: string
  /** Required for a new one; absent: the saved key stays. */
  api_key?: string
  /** Wire protocol format; connector defaults to the agent's default format when omitted on create. */
  api_format?: ProviderApiFormat
  /** Empty: removed (when not required by the agent). */
  model?: string
  /** Optional full list of models for multi-model agents. */
  models?: string[]
  /** Optional per-model display name and reasoning specs for capable native writers. */
  model_specs?: ProviderModelSpec[]
  /** Optional Model Gateway binding metadata. */
  source_provider_id?: string
  source_format?: ProviderApiFormat
  applied_hash?: string
  applied_summary?: AppliedBindingSummary
}

export interface SubscriptionUsage {
  status: "ok" | "signed_out" | "expired" | "refresh_pending" | "error"
  plan?: string
  /** `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `seven_day_fable`, `30_day`, …; `used_percent` 0–100. */
  windows: { name: string; used_percent: number; resets_at?: string }[]
  extra?: { enabled: boolean; monthly_limit?: number; used?: number; currency?: string }
  credits?: number
  error?: string
  queried_at: number
  /** True when returned from the device's persistent `cache.db` snapshot (possibly revalidating in background). */
  cached?: boolean
}

export interface AgentAuthStatus {
  agent_id: string
  status: "authenticated" | "unauthenticated" | "unknown"
  account_label: string | null
  auth_method: string | null
  can_sign_in: boolean
  can_sign_out: boolean
  error: string | null
}

export type ProxyMode = "system" | "direct" | "custom"

export interface ProxySettings {
  mode: ProxyMode
  url: string | null
  no_proxy: string | null
}

export interface AgentProxyConfig {
  mode: ProxyMode
  url?: string | null
  no_proxy?: string | null
}

export type AgentUpdateStatus = "unsupported" | "up_to_date" | "update_available" | "error"
export type AgentUpdateMethodKind = "native" | "script" | "npm" | "brew" | "winget"

export interface AgentUpdateInfo {
  agent_id: string
  supported: boolean
  status: AgentUpdateStatus
  current_version: string | null
  latest_version: string | null
  update_available: boolean
  can_update: boolean
  update_method: AgentUpdateMethodKind | null
  update_command: string | null
  /** Desktop app that owns this installation's updates (e.g. Codex bundled inside ChatGPT.app). */
  update_managed_by?: "chatgpt_app" | "codex_app"
  checked_at: string | null
  cached: boolean
  error: string | null
}

export type AgentUpdateOutcome = "updated" | "up_to_date" | "unchanged" | "unverified" | "failed"

export interface UpdateAgentPackageResult {
  agent_id: string
  method: string
  state: "succeeded" | "failed"
  outcome?: AgentUpdateOutcome
  installed?: boolean
  exit_code: number | null
  error: string | null
  output: string
  previous_version: string | null
  version: string | null
  restarted: boolean
  restart_error?: string | null
}

export type DeviceRemoteUpdateStatus =
  | "unsupported"
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error"

export interface DeviceRemoteUpdateState {
  supported: boolean
  can_auto_install: boolean
  status: DeviceRemoteUpdateStatus
  current_version: string
  latest_version: string | null
  release_notes: string | null
  release_date: string | null
  progress_percent: number | null
  downloaded_bytes: number
  total_bytes: number | null
  bytes_per_second: number | null
  last_checked_at: string | null
  error: string | null
  error_detail: string | null
}

/** An agent of the user's own: a command that speaks ACP. */
export interface NewAgent {
  agent_id?: string
  name: string
  protocol?: "acp" | "aap"
  command: string
  args?: string[]
  env?: Record<string, string>
  proxy?: AgentProxyConfig | null
  enabled?: boolean
}

/** How an agent can be installed on its device; the preferred method first. */
export interface AgentInstall {
  methods: { id: string; command: string; available: boolean; needs?: string }[]
  job?: AgentInstallJob
}

export type AgentInstallJobStage =
  | "preparing"
  | "probing_registry"
  | "bootstrapping_runtime"
  | "downloading"
  | "installing"
  | "verifying"
  | "succeeded"
  | "failed"

/** The newest install of an agent since its Connector started. */
export interface AgentInstallJob {
  method: string
  command?: string
  state: "waiting" | "running" | "succeeded" | "failed" | "cancelled"
  stage?: AgentInstallJobStage
  /** 0..100 when determinate; `null` / omitted when indeterminate. */
  progress?: number | null
  /** Optional contextual source label such as the chosen npm registry host. */
  detail?: string | null
  started_at: Instant
  ended_at?: Instant | null
  exit_code?: number | null
  /** Why it failed, when it was not its exit code. */
  error?: string | null
  /** The end of what it printed. */
  output: string
}

/** aa.v3.Device/update_agent: `reset` first drops every override; `env` values of null remove a variable. */
export interface AgentUpdate {
  id: string
  enabled?: boolean
  /** Only for an agent the user added. */
  name?: string
  command?: string | null
  args?: string[] | null
  env?: Record<string, string | null>
  reset?: boolean
  /** Names of existing env vars to clear when `reset: true`. */
  existing_env_keys?: string[]
  /** Restart the running process immediately if settings change. */
  restart_if_running?: boolean
  approvals?: boolean
  /** 0: never close idle processes. */
  idle_close_minutes?: number
  /** Where its program is, when it is not found by itself; empty: look for it again. */
  program?: string
  /** Temporary conversation subdirectories (`null`: reset built-in agent to catalog defaults). */
  scratch_dirs?: string[] | null
  /** Antigravity only: app data directory for newly created conversations (`null`: reset to CLI default). */
  agy_app_data_dir?: AgyAppDataDir | null
  /** Antigravity only: transport mode (`null`: reset to default `"acp"`). */
  agy_transport?: AgyTransport | null
  /** Codex only: experimental local Go desktop bridge integration (`null`: reset to `false`). */
  codex_desktop_bridge?: boolean | null
  auto_title?: boolean | null
  /** Per-agent outbound proxy configuration (`null`: reset to `system`). */
  proxy?: AgentProxyConfig | null
  /** Declarative plugin settings patch (`secret` fields: non-empty string overwrites, `null` clears, omitted preserves). */
  settings?: Record<string, unknown>
}

/**
 * aa.v3.Sessions/prepare: the agent started ahead of the conversation (as soon as the new-conversation page has an
 * agent and a directory), so its options can be chosen before the first message; `create({ prepared_id })` takes it
 * over. Preparing again before `expires_at` returns the same id and pushes the expiry back.
 */
export interface PreparedAgent {
  prepared_id: string
  agent: AgentKind
  cwd: string
  config: ConfigOption[]
  commands?: CommandDescriptorView[]
  expires_at: Instant
}

export interface SessionProviderOption {
  id: string
  name: string
}

export interface SessionProviderLock {
  thread_provider?: string
  active_provider?: string
  available_providers: SessionProviderOption[]
}

export interface Session {
  id: ID
  title: string
  agent: AgentKind
  device: { id: ID; name: string }
  cwd: string
  branch?: string
  created_at: Instant
  updated_at: Instant
  /** Fractional sort key assigned by Connector (`aa/sort_key`), preserved on optimistic prepend. */
  sort_key?: string
  message_count: number
  config: ConfigOption[]
  capabilities?: SessionCapabilitiesView
  commands?: CommandDescriptorView[]
  /** Side panel layout saved with this conversation on the device (from `aa/layout`). */
  layout?: SessionLayout | null
  /** Populated when the session's recorded model provider is not configured in the agent (e.g. Codex). */
  provider_lock?: SessionProviderLock
  forked_from?: { session_id: ID; message_id: ID }
}

export interface TextPart {
  type: "text"
  text: string
}

export interface ThinkingPart {
  type: "thinking"
  text: string
}

export interface ToolPart {
  type: "tool"
  id: ID
  title: string
  kind: ToolKind
  status: ToolStatus
  input?: unknown
  output?: unknown
  diffs?: { path: string; old_text?: string; new_text: string }[]
  locations?: { path: string; line?: number }[]
  resolved_by?: string
  resolved_by_platform?: string
}

export interface PlanEntry {
  content: string
  status: "pending" | "in_progress" | "completed"
  priority?: "high" | "medium" | "low"
}

export interface PlanPart {
  type: "plan"
  entries: PlanEntry[]
}

export interface ImagePart {
  type: "image"
  path: string
  mime: string
  name: string
  size: number
}

export interface FilePart {
  type: "file"
  path: string
  name: string
  mime: string
  size: number
  isFileRef?: true
}

export interface SubagentPart {
  type: "subagent"
  id: ID
  title: string
  description?: string
  agent_type?: string
  status: "running" | "completed" | "failed" | "cancelled"
  started_at: Instant
  ended_at?: Instant
  tool_count: number
  parts: []
  result?: string
  background?: true
  error?: string
}

export interface CompactionPart {
  type: "compaction"
  id: ID
  status: "running" | "completed" | "failed" | "cancelled"
  trigger?: "manual" | "auto"
  compacted_messages?: number
  compacted_tokens?: number
  summary?: string
  tokens_before?: number
  tokens_after?: number
  at: Instant
  ended_at?: Instant
}

export type CompactPart = CompactionPart

export type AssistantPart =
  | TextPart
  | ThinkingPart
  | ToolPart
  | PlanPart
  | SubagentPart
  | CompactionPart

export type UserPart = TextPart | ImagePart | FilePart
export type Part = AssistantPart | UserPart

export interface UserMessage {
  id: ID
  seq: number
  done: boolean
  role: "user"
  turn_id?: ID
  created_at: Instant
  author?: string
  author_platform?: string
  author_user_id?: string
  author_name?: string
  client_msg_id?: string
  steered?: true
  rewindable?: boolean
  files_restorable?: boolean
  parts: UserPart[]
}

export interface AssistantMessage {
  id: ID
  seq: number
  done: boolean
  role: "assistant"
  turn_id: ID
  created_at: Instant
  subagent_id?: ID
  interrupted?: true
  autonomous?: true
  parts: [AssistantPart]
}

export type Message = UserMessage | AssistantMessage

export interface PermissionOption {
  id: ID
  name: string
  kind: PermissionOptionKind
}

export interface PendingRequest {
  /** View hint only. The original interaction stays answerable. */
  earlierQuestion?: boolean
  request_id: ID
  message_id: ID
  tool_call_id: ID
  title: string
  summary?: string
  role?: string
  blocking?: boolean
  slot_id?: ID
  badge?: { label: string; tone?: "default" | "accent" | "success" | "warning" | "danger" }
  metrics?: { label: string; value: string }[]
  options: PermissionOption[]
  actions?: InteractionActionView[]
}

export interface AnsweredRequest {
  request_id: ID
  by: string
  by_platform?: string
  by_user_id?: string
  by_user_name?: string
  device?: string
  option_id: ID
  at: Instant
}

export interface QueuedMessage {
  client_msg_id: string
  author: string
  content: string
  attachments?: (ImagePart | FilePart)[]
}

export interface BackgroundTask {
  id: ID
  kind: "shell" | "agent" | "other"
  title: string
  status: "running" | "completed" | "failed" | "killed"
  started_at: Instant
  ended_at?: Instant
  exit_code?: number
  output_tail?: string
}

export interface ContextUsage {
  used?: number
  size?: number
  model?: string
  updated_at: Instant
}

// How far the device has got reading the conversation's history. `loading` is not an empty
// conversation: the reader should wait for the snapshot, and `failed` says why it never came.
export type TimelineLoadState = "loading" | "ready" | "failed"

export interface Control {
  state: "idle" | "running" | "error" | "disconnected"
  error?: string
  steer: "native" | "interrupt" | "none"
  pending: PendingRequest[]
  answered?: AnsweredRequest[]
  queued: QueuedMessage[]
  background?: BackgroundTask[]
  slots?: SlotSummaryView[]
  usage?: ContextUsage
  capabilities?: { compact: boolean; compact_instructions?: boolean }
  load?: { state: TimelineLoadState; error?: string; retryable?: boolean }
}

export type WatchEvent =
  | { type: "snapshot"; session: Session; messages: Message[]; has_more: boolean; control: Control; aap_epoch?: string }
  | { type: "message"; message: Message }
  | { type: "item"; message: Message }
  | { type: "control"; control: Control }
  | { type: "session"; session: Session }

export interface DeviceStatus {
  device_id: string
  device_name: string
  platform: DevicePlatform
  hostname: string
  cwd: string
  arch: string
  node_version: string
  connector_version: string
  uptime_seconds: number
  mode: DeviceMode
  allow_mcp: boolean
  allow_local_mcp?: boolean
  allow_cloud_mcp?: boolean
  /** Root directory under AA's user directory for no-project temporary conversations. */
  scratch_root?: string
  /** Per-agent effective temporary conversation subdirectories on this device. */
  agent_scratch_dirs?: Record<string, string[]>
  runtimes: { id: string; name: string; usage?: boolean }[]
}

export interface DeviceSettings {
  mode: DeviceMode
  allow_mcp: boolean
  allow_local_mcp?: boolean
  allow_cloud_mcp?: boolean
  require_pairing_confirm: boolean
  max_rpc_file_bytes: number
  device_name: string
  device_color?: string | null
  idle_sleep_seconds?: number | null
  sort_mode?: "recent" | "manual"
  default_cwd?: string | null
  terminal_proxy?: ProxySettings | null
  telemetry_enabled?: boolean
  telemetry_env_disabled?: boolean
}

export interface DirEntry {
  name: string
  path: string
  is_dir: boolean
  is_symlink: boolean
  size: number
  mtime: string | null
}

export interface ListDirsResult {
  path: string
  parent: string | null
  entries: DirEntry[]
  truncated: boolean
}

export interface ReadFileResult {
  path: string
  size: number
  offset: number
  bytes_read: number
  eof: boolean
  encoding: "utf8" | "base64"
  content: string
  mtime: string
}

export interface TerminalInfo {
  id: string
  title?: string
  cwd: string
  shell: string
  cols: number
  rows: number
  created_at: string
  running: boolean
  exit_code: number | null
  exit_signal: string | null
  exited_at: string | null
  pid: number | null
  mode: TerminalMode
  owner: "user" | "agent"
  controller: TerminalController | null
  generation: number
  viewers: number
}

// aa.v3.Terminals attach protocol (contracts/aa-v3/1.0/terminals.schema.json, docs/v3/terminal-proposal.md).
// Terminal bytes travel as standard base64.

export type TerminalMode = "pty" | "pipe" | "script"

export interface TerminalController {
  /** `e2e:<peer_key>` on encrypted devices, the tunnel principal on normal devices. */
  client_id: string
  label: string
  /** false while the controller's attach is gone but its 10 s grace period has not ended. */
  connected: boolean
  since: string
}

export interface TerminalAttachRequest {
  id: string
  mode?: "view" | "control"
  cols?: number
  rows?: number
  resume_seq?: number
  label?: string
}

export type TerminalInputFrame =
  | { type: "input"; data: string; generation: number }
  | { type: "resize"; cols: number; rows: number; generation: number }
  | { type: "claim"; cols?: number; rows?: number; keep_size?: boolean }
  | { type: "release" }

export type TerminalRejectReason = "not_controller" | "stale_generation" | "agent_owned"

export type TerminalOutputFrame =
  | { type: "snapshot"; data: string; seq: number; cols: number; rows: number }
  | { type: "output"; data: string; seq: number }
  | {
      type: "control"
      controller: TerminalController | null
      generation: number
      you: boolean
      cols: number
      rows: number
    }
  | { type: "rejected"; reason: TerminalRejectReason; generation: number }
  | { type: "exit"; exit_code: number | null; exit_signal?: string | null }

export interface McpGrantView {
  id: string
  client_id: string
  client_name: string
  scopes: McpScope[]
  device_ids: string[]
  expires_at: number
  revoked_at: string | null
  created_at: string
}

/** `GET /oauth/authorize` (Bearer) consent preview from `server-v3` `McpService.consent_preview`. */
export interface McpConsentScopeView {
  scope: McpScope
  default_checked: boolean
  high_risk: boolean
}

export interface McpConsentPreview {
  client_id: string
  client_name: string
  redirect_uri: string
  scopes: McpConsentScopeView[]
  eligible_devices: { id: string; name: string; platform: DevicePlatform }[]
  note?: string
}

/** `POST /oauth/authorize` (Bearer) approval result. */
export interface McpAuthorizeApproveResponse {
  code: string
  redirect_url: string
}

// ---------------------------------------------------------------------------
// Cloud Drive (T517)
// ---------------------------------------------------------------------------

export type DrivePurpose = "transfer" | "assistant_vfs"
export type DriveEncryptionMode = "none" | "account_dek" | "ephemeral_key"
/** What an upload does when its target path is taken: "name (1)" (rename), 409 (fail) or supersede (replace). */
export type DriveConflictPolicy = "rename" | "fail" | "replace"
/** The two server-created folders: /Transfers and /Orches (Orches' cloud workspace). */
export type DriveSystemFolder = "transfers" | "orches"

export interface PresignedHttpTarget {
  method: "PUT" | "GET"
  url: string
  headers: Record<string, string>
  expires_at: string
}

export interface DriveFileView {
  id: string
  purpose: DrivePurpose
  status: "pending" | "ready"
  size_bytes: number
  sha256: string
  etag: string | null
  filename: string | null
  mime_type: string | null
  vfs_path: string | null
  /** Normalized absolute drive path, e.g. "/报告/2026/q3.pdf" (for a pending upload: where it will land). */
  path: string
  name: string
  parent_path: string
  /** Canonical text reference, e.g. "drive:/报告/2026/q3.pdf". */
  ref: string
  /** Inside /Orches: only Orches' own sync writes there (list, download, delete only). */
  managed: boolean
  encryption_mode: DriveEncryptionMode
  encryption_nonce: string | null
  encryption_key_version: number | null
  encrypted_meta: string | null
  source_device_id: string | null
  ttl_seconds: number
  created_at: string
  completed_at: string | null
  expires_at: string
}

export interface DriveFolderView {
  id: string
  path: string
  name: string
  parent_path: string
  ref: string
  system: DriveSystemFolder | null
  managed: boolean
  created_at: string
  updated_at: string
}

/** `GET /drive/entries`: one folder's subfolders and live files (each with its expiry). */
export interface DriveEntriesResponse {
  path: string
  ref: string
  /** null for the root folder. */
  folder: DriveFolderView | null
  folders: DriveFolderView[]
  files: DriveFileView[]
  total_files: number
  quota: DriveQuotaView
}

export interface DriveFolderMoveResponse {
  folder: DriveFolderView
  moved_folders: number
  moved_files: number
}

export interface DriveShareLinkView {
  id: string
  file_id: string
  code: string
  url: string
  expires_at: string
  download_count: number
  last_downloaded_at?: string | null
  created_at: string
}

export interface ListDriveShareLinksResponse {
  links: DriveShareLinkView[]
}

export interface DriveFolderDeleteResponse {
  ok: boolean
  deleted_folders: number
  deleted_files: number
}

/** `GET /drive/resolve?path=…|ref=drive:/…`. */
export interface DriveResolveResponse {
  kind: "file" | "folder"
  path: string
  ref: string
  folder: DriveFolderView | null
  file: DriveFileView | null
}

export type DriveTransferApiStatus =
  | "hashing"
  | "uploading"
  | "completing"
  | "done"
  | "failed"
  | "cancelled"

export type DriveTransferProgressPhase = "hashing" | "uploading" | "completing"

export type DriveTransferSourceKind = "browser" | "device" | "attachment" | "mcp" | "mobile"

export interface DriveTransferTaskView {
  id: string
  file_id: string
  name: string | null
  encrypted: boolean
  folder: string
  drive_path: string | null
  size_bytes: number
  transferred_bytes: number
  bytes_per_second: number | null
  status: DriveTransferApiStatus
  source_kind: DriveTransferSourceKind
  source_device_id: string | null
  source_device_name: string | null
  source_path: string | null
  error: string | null
  created_at_ms: number
  updated_at_ms: number
  completed_at_ms: number | null
}

export interface ListDriveTransfersResponse {
  transfers: DriveTransferTaskView[]
}

export type DriveTransferSseEvent =
  | { event: "upsert"; data: DriveTransferTaskView }
  | { event: "remove"; data: { file_id: string } }
  | { event: "cleared"; data: { removed_ids: string[] } }

export interface DriveQuotaView {
  enabled: boolean
  rpc_direct_max_bytes: number
  quota_bytes: number | null
  used_bytes: number
  reserved_bytes: number
  remaining_bytes: number | null
  max_file_bytes: number | null
  default_ttl_seconds: number
  max_ttl_seconds: number
  file_count: number
  policy_source: string
}

export interface AdminDrivePolicyResponse {
  user_id: string
  override: {
    quota_bytes: number | null
    max_file_bytes: number | null
    default_ttl_seconds: number | null
    max_ttl_seconds: number | null
    updated_by: string | null
    updated_at: string | null
  } | null
  effective: DriveQuotaView
}

// ---------------------------------------------------------------------------
// Portable Assistant Sync, KEK/DEK Envelope & Tokens Anywhere (T516 / T518)
// ---------------------------------------------------------------------------

export type AssistantKdf = "pbkdf2-sha256" | "argon2id"

export interface AssistantKeyEnvelopeView {
  kdf: AssistantKdf
  kdf_params: Record<string, number | string>
  salt: string
  wrap_alg: "AES-256-GCM"
  wrap_nonce: string | null
  wrapped_dek: string
  key_version: number
  dek_epoch: number
  created_at: string
  updated_at: string
}

export interface AssistantEncryptionStatusResponse {
  enabled: boolean
  envelope: AssistantKeyEnvelopeView | null
}

export interface UserProviderRecordView {
  id: string
  encrypted: boolean
  deleted: boolean
  updated_at: number
  hash: string
  device: string
  schema_version?: number
  model_mode?: ProfileModelMode
  name?: string | null
  base_url?: string | null
  api_format?: ProviderApiFormat | null
  api_key?: string | null
  has_key?: boolean
  model?: string | null
  models?: string[] | null
  endpoints?: ProfileEndpointConfig[] | null
  model_entries?: ProfileModelEntry[] | null
  models_fetched_at?: number | null
  key_version?: number | null
  dek_epoch?: number | null
  nonce?: string | null
  ciphertext?: string | null
}

export interface TokensModelOverrideEntry {
  enabled?: boolean
  name?: string | null
  reasoning?: ReasoningEffort | null
}

export interface TokensModelOverrides {
  models: Record<string, TokensModelOverrideEntry>
  disabled_formats: ProviderApiFormat[]
  manual_models: ProfileModelEntry[]
  updated_at?: number
}

export interface ListUserProvidersResponse {
  providers: UserProviderRecordView[]
  max_providers: number
}

export interface AssistantConversationMeta {
  id: string
  encrypted: boolean
  title: string | null
  encrypted_meta: string | null
  meta_nonce: string | null
  key_version: number | null
  dek_epoch: number | null
  updated_at: number
  hash: string
  device: string
  size: number
}

export interface AssistantConversationDetail extends AssistantConversationMeta {
  settings: Record<string, unknown> | null
  messages: Record<string, unknown>[] | null
  nonce: string | null
  ciphertext: string | null
}

export interface AssistantConversationTombstone {
  id: string
  deleted_at: number
}

export interface ListAssistantConversationsResponse {
  conversations: AssistantConversationMeta[]
  tombstones?: AssistantConversationTombstone[]
  max_conversations: number
  max_conversation_bytes: number
}

export interface AssistantTokensView {
  connected: boolean
  key: string | null
  prefix: string | null
  connected_at: string | null
  refreshed_at: string | null
  kept: boolean | null
  hint: string | null
  tokens_url: string
  client_id: string
  available_sites?: string[]
  model_overrides?: TokensModelOverrides | null
}

export interface AssistantTokensBalanceView {
  connected: boolean
  available?: string | null
  balance?: string | null
  held?: string | null
  bonus?: string | null
  currency?: string
  tokens_url?: string | null
  billing_url?: string | null
  reason?: string | null
}

export interface AssistantTokensDeviceStartView {
  tokens_url: string
  client_id: string
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

export interface AssistantTokensDevicePollView {
  status: "pending" | "approved" | "denied" | "expired"
  interval?: number | null
  tokens?: AssistantTokensView | null
}
