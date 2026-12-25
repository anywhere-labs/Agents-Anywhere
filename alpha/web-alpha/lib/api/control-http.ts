// Typed HTTP client for Agents Anywhere v3 control plane (`server-v3`).
// Supports simple password auth (local mode), OIDC client Bearer tokens (oidc mode),
// Cloud Drive presigned S3 transfers, Assistant sync/SSE/KEK-DEK/Tokens, and MCP grants.

import { sha256Base64Url } from "@/lib/crypto/webcrypto"
import type {
  AcceptShareInviteResponse,
  AdminDrivePolicyResponse,
  AssistantConversationDetail,
  AssistantConversationMeta,
  AssistantEncryptionStatusResponse,
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensDevicePollView,
  AssistantTokensDeviceStartView,
  AssistantTokensView,
  AuthConfigResponse,
  AuthTokenResponse,
  ClientRouterTokenResponse,
  CreateShareInviteRequest,
  CreateShareInviteResponse,
  DeviceAuthClaimResponse,
  DeviceAuthPreview,
  DeviceMode,
  DevicePlatform,
  DeviceRouterTokenResponse,
  DeviceSharesListResponse,
  DriveConflictPolicy,
  DriveEncryptionMode,
  DriveEntriesResponse,
  DriveFileView,
  DriveFolderDeleteResponse,
  DriveFolderMoveResponse,
  DriveFolderView,
  DrivePurpose,
  DriveQuotaView,
  DriveResolveResponse,
  DriveShareLinkView,
  DriveTransferProgressPhase,
  DriveTransferSourceKind,
  DriveTransferSseEvent,
  DriveTransferTaskView,
  ListAssistantConversationsResponse,
  ListDriveShareLinksResponse,
  ListDriveTransfersResponse,
  ListUserProvidersResponse,
  McpAuthorizeApproveResponse,
  McpConsentPreview,
  McpGrantView,
  McpScope,
  MobileLoginQrCreateResponse,
  MobileLoginStatusResponse,
  PresignedHttpTarget,
  PushPreferencesView,
  PutPushPreferencesRequest,
  RegisterDeviceResponse,
  RevokeShareResponse,
  ShareInvitePreviewResponse,
  TokensModelOverrides,
  UserProviderRecordView,
  UserView,
} from "@/lib/types/v3"
import { clientPlatform, controlFetchUrl, ensureDesktopAllowedOrigin } from "@/lib/platform/desktop"

export class ControlApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "ControlApiError"
    this.status = status
    this.code = code
  }
}

export function normalizeServerUrl(url?: string | null): string {
  const raw = (url ?? "").trim()
  if (raw) return raw.replace(/\/+$/, "")
  const envUrl = (process.env.NEXT_PUBLIC_AA_CONTROL_URL ?? "").trim()
  if (envUrl) return envUrl.replace(/\/+$/, "")
  return "/api/control"
}

/**
 * Validates and normalizes a user-entered self-hosted server URL (matching AA v2 `normalizeServerOrigin`).
 * Bare hostnames automatically receive `https://`; credentials, query strings, and fragments are rejected.
 */
export function normalizeCustomServerUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("empty_server_url")
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error("invalid_server_url")
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("invalid_server_url")
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "")
  return cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin
}

export interface ControlHttpResponse {
  ok: boolean
  status: number
  statusText: string
  headers: Headers
  text: () => Promise<string>
}

export type ControlHttpTransport = (
  serverUrl: string,
  relativePath: string,
  init: RequestInit
) => Promise<ControlHttpResponse>

let customControlHttpTransport: ControlHttpTransport | null = null

/**
 * Override the HTTP transport for `control-http.ts` (used by `MobileControlHttpAdapter`
 * to route relative paths through `aa.native/3` `http.request` without exposing tokens to WebView).
 */
export function setControlHttpTransport(transport: ControlHttpTransport | null): () => void {
  customControlHttpTransport = transport
  return () => {
    if (customControlHttpTransport === transport) {
      customControlHttpTransport = null
    }
  }
}

async function requestJson<T>(
  serverUrl: string,
  path: string,
  init: RequestInit & { token?: string | null } = {}
): Promise<T> {
  const { token, headers, ...rest } = init
  const merged = new Headers(headers)
  if (!merged.has("Accept")) merged.set("Accept", "application/json")
  if (rest.body && typeof rest.body === "string" && !merged.has("Content-Type")) {
    merged.set("Content-Type", "application/json")
  }
  if (token) merged.set("Authorization", `Bearer ${token}`)

  let res: ControlHttpResponse
  if (customControlHttpTransport) {
    res = await customControlHttpTransport(serverUrl, path, {
      ...rest,
      headers: merged,
    })
  } else {
    const rawTarget = `${normalizeServerUrl(serverUrl)}${path}`
    await ensureDesktopAllowedOrigin(rawTarget)
    res = await fetch(controlFetchUrl(rawTarget), {
      ...rest,
      headers: merged,
    })
  }
  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (!res.ok) {
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
    const code = typeof obj?.code === "string" ? obj.code : `http_${res.status}`
    const detail =
      typeof obj?.detail === "string"
        ? obj.detail
        : typeof obj?.message === "string"
          ? obj.message
          : res.statusText || `HTTP ${res.status}`
    throw new ControlApiError(res.status, code, detail)
  }
  return parsed as T
}

// ---------------------------------------------------------------------------
// Auth & Control Bootstrap
// ---------------------------------------------------------------------------

export function fetchAuthConfig(serverUrl: string): Promise<AuthConfigResponse> {
  return requestJson<AuthConfigResponse>(serverUrl, "/auth/config")
}

export interface ServerHealthResponse {
  status?: string
  channel?: "release" | "alpha"
  previews_enabled?: boolean
}

export function fetchServerHealth(
  serverUrl: string,
  signal?: AbortSignal
): Promise<ServerHealthResponse> {
  return requestJson<ServerHealthResponse>(serverUrl, "/healthz", {
    cache: "no-store",
    signal,
  })
}

export interface PublicAnnouncement {
  markdown: string
  published_at: string
}

export interface PublicAnnouncementResponse {
  announcement: PublicAnnouncement | null
  read_at?: string | null
}

/** Public active service announcement (`GET /announcement`, optionally authenticated for cross-device read sync). */
export function fetchPublicAnnouncement(
  serverUrl: string,
  signal?: AbortSignal,
  accessToken?: string | null
): Promise<PublicAnnouncementResponse> {
  return requestJson<PublicAnnouncementResponse>(serverUrl, "/announcement", {
    cache: "no-store",
    signal,
    ...(accessToken ? { token: accessToken } : {}),
  })
}

export function acknowledgePublicAnnouncement(
  serverUrl: string,
  publishedAt: string,
  accessToken: string
): Promise<{ read_at: string }> {
  return requestJson<{ read_at: string }>(serverUrl, "/announcement/read", {
    method: "POST",
    token: accessToken,
    body: JSON.stringify({ published_at: publishedAt }),
  })
}

export function loginWithPassword(
  serverUrl: string,
  payload: { email: string; password: string; client_id?: string }
): Promise<AuthTokenResponse> {
  return requestJson<AuthTokenResponse>(serverUrl, "/auth/login", {
    method: "POST",
    body: JSON.stringify({ ...payload, client_platform: clientPlatform() }),
  })
}

export function registerWithPassword(
  serverUrl: string,
  payload: {
    email: string
    password: string
    display_name: string
    setup_token?: string
    client_id?: string
  }
): Promise<AuthTokenResponse> {
  return requestJson<AuthTokenResponse>(serverUrl, "/auth/register", {
    method: "POST",
    body: JSON.stringify({ ...payload, client_platform: clientPlatform() }),
  })
}

export function refreshLocalSession(
  serverUrl: string,
  refreshToken: string
): Promise<AuthTokenResponse> {
  return requestJson<AuthTokenResponse>(serverUrl, "/auth/refresh", {
    method: "POST",
    body: JSON.stringify({ refresh_token: refreshToken }),
  })
}

export function logoutLocalSession(serverUrl: string, refreshToken: string): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(serverUrl, "/auth/logout", {
    method: "POST",
    body: JSON.stringify({ refresh_token: refreshToken }),
  })
}

export function fetchMe(
  serverUrl: string,
  token: string,
  opts?: { force?: boolean }
): Promise<UserView> {
  const path = opts?.force ? "/auth/me?force=1" : "/auth/me"
  return requestJson<UserView>(serverUrl, path, { token, cache: "no-store" })
}

// ── RFC 8628 Device Flow Claiming (`/auth/device/preview` & `/auth/device/claim`) ──

export function previewDeviceAuthorization(
  serverUrl: string,
  token: string,
  userCode: string
): Promise<DeviceAuthPreview> {
  return requestJson<DeviceAuthPreview>(
    serverUrl,
    `/auth/device/preview?user_code=${encodeURIComponent(userCode)}`,
    { token }
  )
}

export function claimDeviceAuthorization(
  serverUrl: string,
  token: string,
  userCode: string
): Promise<DeviceAuthClaimResponse> {
  return requestJson<DeviceAuthClaimResponse>(serverUrl, "/auth/device/claim", {
    method: "POST",
    token,
    body: JSON.stringify({ user_code: userCode }),
  })
}

/**
 * Resolves a control-plane `serverUrl` (which may be a relative path like `"/api/control"` in browser deployments)
 * into an absolute `http(s)://...` URL suitable for a mobile app scanning a QR code on a separate device.
 */
export function resolveQrServerUrl(serverUrl: string, browserOrigin?: string): string {
  const normalized = normalizeServerUrl(serverUrl)
  if (normalized.startsWith("/")) {
    const origin = (
      browserOrigin ?? (typeof window !== "undefined" ? window.location.origin : "")
    )
      .trim()
      .replace(/\/+$/, "")
    if (!origin) throw new Error("missing_browser_origin")
    return `${origin}${normalized}`
  }
  return normalizeCustomServerUrl(normalized)
}

export function createMobileLoginQr(
  serverUrl: string,
  token: string,
  signal?: AbortSignal
): Promise<MobileLoginQrCreateResponse> {
  return requestJson<MobileLoginQrCreateResponse>(serverUrl, "/auth/mobile-login/qr", {
    method: "POST",
    token,
    cache: "no-store",
    signal,
  })
}

export function fetchMobileLoginStatus(
  serverUrl: string,
  token: string,
  loginToken: string,
  signal?: AbortSignal
): Promise<MobileLoginStatusResponse> {
  return requestJson<MobileLoginStatusResponse>(serverUrl, "/auth/mobile-login/status", {
    method: "POST",
    token,
    cache: "no-store",
    signal,
    body: JSON.stringify({ login_token: loginToken }),
  })
}

export function confirmMobileLogin(
  serverUrl: string,
  token: string,
  loginToken: string,
  approved: boolean,
  signal?: AbortSignal
): Promise<MobileLoginStatusResponse> {
  return requestJson<MobileLoginStatusResponse>(serverUrl, "/auth/mobile-login/confirm", {
    method: "POST",
    token,
    cache: "no-store",
    body: JSON.stringify({ login_token: loginToken, approved }),
    ...(signal ? { signal } : {}),
  })
}

// ── Admin Port Previews (`/admin/previews*`, spec §5) ──

export interface AdminPreviewRecord {
  preview_id: string
  user_id: string
  user_email?: string | null
  device_id: string
  url: string
  subdomain: string
  visibility: "private" | "public"
  title: string | null
  created_at: string
  expires_at: string
}

export interface AdminPreviewPolicyRecord {
  user_id: string
  email?: string | null
  display_name?: string | null
  allow_private: boolean | null
  allow_public: boolean | null
  max_active: number | null
  max_ttl_minutes: number | null
}

export interface PreviewAuthCodeResponse {
  code: string
  redirect_url: string
  expires_in: number
}

export interface UserPreviewSummary {
  preview_id: string
  device_id: string
  url: string
  subdomain: string
  local_host: string
  local_port: number
  visibility: "private" | "public"
  title: string | null
  created_at: string
  expires_at: string
}

export function listUserPreviews(
  serverUrl: string,
  token: string
): Promise<{ previews: UserPreviewSummary[] }> {
  return requestJson<{ previews: UserPreviewSummary[] }>(serverUrl, "/previews", { token })
}

export function createPreviewAuthCode(
  serverUrl: string,
  token: string,
  previewId: string,
  nextPath = "/"
): Promise<PreviewAuthCodeResponse> {
  return requestJson<PreviewAuthCodeResponse>(
    serverUrl,
    `/previews/${encodeURIComponent(previewId)}/auth-code`,
    {
      method: "POST",
      token,
      body: JSON.stringify({ next_path: nextPath }),
    }
  )
}

export function listAdminPreviews(
  serverUrl: string,
  token: string,
  params?: { user_id?: string; q?: string; limit?: number; offset?: number }
): Promise<{ previews: AdminPreviewRecord[] }> {
  const q = new URLSearchParams()
  if (params?.user_id) q.set("user_id", params.user_id)
  if (params?.q) q.set("q", params.q)
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.offset != null) q.set("offset", String(params.offset))
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson<{ previews: AdminPreviewRecord[] }>(serverUrl, `/admin/previews${qs}`, { token })
}

export function revokeAdminPreview(
  serverUrl: string,
  token: string,
  previewId: string
): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    serverUrl,
    `/admin/previews/${encodeURIComponent(previewId)}`,
    { method: "DELETE", token }
  )
}

export function listAdminPreviewPolicies(
  serverUrl: string,
  token: string,
  params?: { user_id?: string; q?: string; limit?: number; offset?: number }
): Promise<{ policies: AdminPreviewPolicyRecord[] }> {
  const q = new URLSearchParams()
  if (params?.user_id) q.set("user_id", params.user_id)
  if (params?.q) q.set("q", params.q)
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.offset != null) q.set("offset", String(params.offset))
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson<{ policies: AdminPreviewPolicyRecord[] }>(
    serverUrl,
    `/admin/previews/policies${qs}`,
    { token }
  )
}

export function setAdminPreviewPolicy(
  serverUrl: string,
  token: string,
  userId: string,
  patch: Partial<Omit<AdminPreviewPolicyRecord, "user_id" | "email" | "display_name">>
): Promise<AdminPreviewPolicyRecord> {
  return requestJson<AdminPreviewPolicyRecord>(
    serverUrl,
    `/admin/previews/policies/${encodeURIComponent(userId)}`,
    {
      method: "PUT",
      token,
      body: JSON.stringify(patch),
    }
  )
}

// ── Admin Console: Analytics, Users, Devices, Audit, Settings & Announcements ──

export type AdminUserMatchField = "id" | "email" | "display_name" | "oauth_email"
export type AdminUserSortField =
  | "created_desc"
  | "created_asc"
  | "last_active_desc"
  | "devices_desc"
  | "drive_desc"
export type AnalyticsCacheSource = "prewarm" | "cache" | "live"

export interface AdminUserSearchHit {
  id: string
  email: string | null
  display_name: string
  avatar?: string | null
  role: string
  disabled: boolean
  matched_via: AdminUserMatchField
}

export interface AdminUserOAuthAccount {
  provider: string
  subject: string
  email: string | null
  display_name: string | null
  created_at: string
}

export interface AdminTopDriveUser {
  user_id: string
  email: string | null
  display_name: string | null
  used_bytes: number
  file_count: number
}

export interface AdminAnalyticsLive {
  total_users: number
  active_users_24h: number
  active_users_7d: number
  active_users_30d: number
  disabled_users: number
  admin_users: number
  users_with_devices: number
  dau_mau_ratio: number
  wau_mau_ratio: number
  new_users_24h: number
  new_users_7d: number
  new_users_prev_7d: number
  active_users_prev_7d: number
  new_devices_7d: number
  new_devices_prev_7d: number
  total_devices: number
  online_devices: number
  online_normal_devices: number
  online_encrypted_devices: number
  e2ee_device_ratio: number
  devices_by_platform: Record<string, number>
  devices_by_mode: Record<string, number>
  clients_by_platform: Record<string, number>
  active_clients_30d_by_platform: Record<string, number>
  active_previews: number
  active_private_previews: number
  active_public_previews: number
  drive_enabled: boolean
  drive_total_files: number
  drive_used_bytes: number
  drive_reserved_bytes: number
  top_drive_users: AdminTopDriveUser[]
  assistant_conversations: number
  assistant_encrypted_conversations: number
  assistant_e2ee_users: number
  assistant_tokens_users: number
  active_mcp_grants: number
  registered_mcp_clients: number
  postgres_ok: boolean
  redis_ok: boolean
  meshcall_routers_ok: boolean
  push_queues: Record<string, number>
  uptime_seconds: number
  version: string
  auth_mode: "local" | "oidc"
  cache_hit: boolean
  cache_source: AnalyticsCacheSource
  cached_at: string | null
  compute_ms: number
  prewarm_enabled: boolean
  last_prewarm_at: string | null
  server_time: string
}

export interface AdminAnalyticsDailyPoint {
  date: string
  new_users: number
  active_users: number
  new_devices: number
  tunnels_opened: number
  previews_created: number
  mcp_calls: number
  drive_uploads: number
  drive_upload_bytes: number
  audit_events: number
  cumulative_users: number
  cumulative_devices: number
}

export interface AdminMetricDelta {
  current: number
  previous: number
  delta_pct: number | null
}

export interface AdminAnalyticsPeriodComparison {
  new_users: AdminMetricDelta
  new_devices: AdminMetricDelta
  tunnels_opened: AdminMetricDelta
  previews_created: AdminMetricDelta
  mcp_calls: AdminMetricDelta
  drive_uploads: AdminMetricDelta
  drive_upload_bytes: AdminMetricDelta
}

export interface AdminHourlyActivityPoint {
  hour: number
  events: number
}

export interface AdminRetentionCohortPoint {
  cohort_start: string
  cohort_end: string
  cohort_size: number
  d1_retained: number | null
  d1_rate: number | null
  d7_retained: number | null
  d7_rate: number | null
  d30_retained: number | null
  d30_rate: number | null
}

export interface AdminKeyCountItem {
  key: string
  count: number
}

export interface AdminAnalyticsTrends {
  from_date: string
  to_date: string
  days: number
  timezone: string
  series: AdminAnalyticsDailyPoint[]
  comparison: AdminAnalyticsPeriodComparison
  hourly_activity: AdminHourlyActivityPoint[]
  retention: AdminRetentionCohortPoint[]
  top_actions: AdminKeyCountItem[]
  connector_versions: AdminKeyCountItem[]
  cache_hit: boolean
  cache_source: AnalyticsCacheSource
  cached_at: string | null
  compute_ms: number
  rollup_days_reused: number
  rollup_days_computed: number
  server_time: string
}

export type TelemetryChannelFilter = "release" | "beta" | "alpha"

export interface AdminTelemetryDimensionItem {
  platform?: string | null
  key: string
  events: number
  devices: number
}

export interface AdminTelemetryAgentUsageItem {
  agent_id: string
  sessions: number
  turns: number
  devices: number
}

export interface AdminTelemetryConnectionItem {
  connection: string
  ok_count: number
  error_count: number
  latency_buckets: Record<string, number>
  devices: number
}

export interface AdminTelemetryLifecycleItem {
  agent_id: string
  op: string
  ok_count: number
  error_count: number
  top_errors: AdminKeyCountItem[]
}

export interface AdminTelemetryErrorItem {
  module: string
  error_code: string
  events: number
  devices: number
}

export interface AdminTelemetryDailyPoint {
  date: string
  events: number
  active_devices: number
  sessions: number
  turns: number
}

export interface AdminTelemetryInsights {
  from_date: string
  to_date: string
  days: number
  channel: TelemetryChannelFilter | null
  total_events: number
  active_anon_devices: number
  by_channel: AdminKeyCountItem[]
  app_versions: AdminTelemetryDimensionItem[]
  os_versions: AdminTelemetryDimensionItem[]
  android_webviews: AdminTelemetryDimensionItem[]
  form_factors: AdminTelemetryDimensionItem[]
  agents_installed: AdminTelemetryDimensionItem[]
  agents_active: AdminTelemetryAgentUsageItem[]
  features: AdminTelemetryDimensionItem[]
  connections: AdminTelemetryConnectionItem[]
  agent_lifecycle: AdminTelemetryLifecycleItem[]
  client_errors: AdminTelemetryErrorItem[]
  daily_series: AdminTelemetryDailyPoint[]
  server_time: string
}

export interface AdminServiceInfo {
  version: string
  auth_mode: "local" | "oidc"
  public_origin: string
  web_origin: string | null
  database_dialect: string
  database_target: string
  postgres_ok: boolean
  redis_ok: boolean
  meshcall_routers_ok: boolean
  router_ids: string[]
  drive_enabled: boolean
  previews_enabled: boolean
  push_status: Record<string, unknown>
  started_at: string
  uptime_seconds: number
  server_time: string
}

export interface AdminAnnouncementSettings {
  enabled: boolean
  markdown: string
  published_at: string | null
}

export interface AdminSystemSettings {
  auth_mode: "local" | "oidc"
  registration_open: boolean
  preview_enabled: boolean
  preview_public_enabled: boolean
  announcement: AdminAnnouncementSettings
  server_time: string
}

export interface AdminUserSummary {
  id: string
  email: string | null
  display_name: string
  avatar?: string | null
  role: string
  disabled: boolean
  created_at: string
  updated_at: string
  device_count: number
  online_device_count: number
  drive_used_bytes: number
  active_previews: number
  active_mcp_grants: number
  last_active_at: string | null
}

export interface AdminDeviceSummary {
  id: string
  user_id: string
  user_email: string | null
  user_display_name: string | null
  name: string
  platform: DevicePlatform
  connector_version: string
  mode_hint: DeviceMode
  presence: "online" | "offline"
  created_at: string
  last_seen_at: string
}

export interface AdminAuditLogEntry {
  id: string
  user_id: string
  user_email: string | null
  actor: string
  action: string
  device_id: string | null
  session_id: string | null
  metadata: Record<string, unknown>
  created_at: string
}

export interface AdminDrivePolicySummary {
  user_id: string
  email: string | null
  display_name: string | null
  used_bytes: number
  file_count: number
  override: AdminDrivePolicyResponse["override"]
}

export interface AdminUserDetail {
  user: AdminUserSummary
  oauth_accounts: AdminUserOAuthAccount[]
  recent_devices: AdminDeviceSummary[]
  drive_policy: AdminDrivePolicyResponse["override"]
  preview_policy: AdminPreviewPolicyRecord | null
  recent_audit_logs: AdminAuditLogEntry[]
  client_platforms: Record<string, number>
  server_time: string
}

export function fetchAdminAnalyticsLive(
  serverUrl: string,
  token: string,
  params?: { fresh?: boolean }
): Promise<AdminAnalyticsLive> {
  const qs = params?.fresh ? "?fresh=true" : ""
  return requestJson<AdminAnalyticsLive>(serverUrl, `/admin/analytics/live${qs}`, { token })
}

export function fetchAdminAnalyticsTrends(
  serverUrl: string,
  token: string,
  params?: { days?: number; tz?: string; fresh?: boolean }
): Promise<AdminAnalyticsTrends> {
  const q = new URLSearchParams()
  if (params?.days != null) q.set("days", String(params.days))
  if (params?.tz) q.set("tz", params.tz)
  if (params?.fresh) q.set("fresh", "true")
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson<AdminAnalyticsTrends>(serverUrl, `/admin/analytics/trends${qs}`, { token })
}

export function parseAdminTelemetryInsights(raw: unknown): AdminTelemetryInsights {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const num = (v: unknown, fallback = 0): number =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback
  const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback)
  const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])
  const rawChannel = obj.channel
  const channel: TelemetryChannelFilter | null =
    rawChannel === "release" || rawChannel === "beta" || rawChannel === "alpha"
      ? rawChannel
      : null

  return {
    from_date: str(obj.from_date),
    to_date: str(obj.to_date),
    days: num(obj.days, 30),
    channel,
    total_events: num(obj.total_events),
    active_anon_devices: num(obj.active_anon_devices),
    by_channel: arr<AdminKeyCountItem>(obj.by_channel),
    app_versions: arr<AdminTelemetryDimensionItem>(obj.app_versions),
    os_versions: arr<AdminTelemetryDimensionItem>(obj.os_versions),
    android_webviews: arr<AdminTelemetryDimensionItem>(obj.android_webviews),
    form_factors: arr<AdminTelemetryDimensionItem>(obj.form_factors),
    agents_installed: arr<AdminTelemetryDimensionItem>(obj.agents_installed),
    agents_active: arr<AdminTelemetryAgentUsageItem>(obj.agents_active),
    features: arr<AdminTelemetryDimensionItem>(obj.features),
    connections: arr<AdminTelemetryConnectionItem>(obj.connections).map((c) => ({
      connection: str(c?.connection, "unknown"),
      ok_count: num(c?.ok_count),
      error_count: num(c?.error_count),
      latency_buckets:
        c?.latency_buckets && typeof c.latency_buckets === "object" ? c.latency_buckets : {},
      devices: num(c?.devices),
    })),
    agent_lifecycle: arr<AdminTelemetryLifecycleItem>(obj.agent_lifecycle).map((l) => ({
      agent_id: str(l?.agent_id, "custom"),
      op: str(l?.op, "launch"),
      ok_count: num(l?.ok_count),
      error_count: num(l?.error_count),
      top_errors: arr<AdminKeyCountItem>(l?.top_errors),
    })),
    client_errors: arr<AdminTelemetryErrorItem>(obj.client_errors),
    daily_series: arr<AdminTelemetryDailyPoint>(obj.daily_series),
    server_time: str(obj.server_time),
  }
}

/**
 * Fetch anonymous Product Experience Insights (`GET /admin/analytics/telemetry`).
 * Returns `null` cleanly when talking to an older control server (HTTP 404/501) so `/admin` never breaks.
 */
export async function fetchAdminTelemetryInsights(
  serverUrl: string,
  token: string,
  params?: { days?: number; channel?: TelemetryChannelFilter | null }
): Promise<AdminTelemetryInsights | null> {
  const q = new URLSearchParams()
  if (params?.days != null) q.set("days", String(params.days))
  if (params?.channel) q.set("channel", params.channel)
  const qs = q.toString() ? `?${q.toString()}` : ""
  try {
    const raw = await requestJson<unknown>(serverUrl, `/admin/analytics/telemetry${qs}`, { token })
    return parseAdminTelemetryInsights(raw)
  } catch (err) {
    if (err instanceof ControlApiError && (err.status === 404 || err.status === 501)) {
      return null
    }
    throw err
  }
}

export function fetchAdminServiceInfo(serverUrl: string, token: string): Promise<AdminServiceInfo> {
  return requestJson<AdminServiceInfo>(serverUrl, "/admin/service", { token })
}

export function fetchAdminSystemSettings(serverUrl: string, token: string): Promise<AdminSystemSettings> {
  return requestJson<AdminSystemSettings>(serverUrl, "/admin/settings", { token })
}

export function updateAdminSystemSettings(
  serverUrl: string,
  token: string,
  patch: Partial<Omit<AdminSystemSettings, "auth_mode" | "server_time">>
): Promise<AdminSystemSettings> {
  return requestJson<AdminSystemSettings>(serverUrl, "/admin/settings", {
    method: "PATCH",
    token,
    body: JSON.stringify(patch),
  })
}

export function searchAdminUsers(
  serverUrl: string,
  token: string,
  params?: { q?: string; limit?: number; include_disabled?: boolean },
  signal?: AbortSignal
): Promise<{ users: AdminUserSearchHit[] }> {
  const q = new URLSearchParams()
  if (params?.q) q.set("q", params.q)
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.include_disabled != null) q.set("include_disabled", String(params.include_disabled))
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson<{ users: AdminUserSearchHit[] }>(serverUrl, `/admin/users/search${qs}`, {
    token,
    signal,
  })
}

export function fetchAdminUserDetail(
  serverUrl: string,
  token: string,
  userId: string
): Promise<AdminUserDetail> {
  return requestJson<AdminUserDetail>(
    serverUrl,
    `/admin/users/${encodeURIComponent(userId)}`,
    { token }
  )
}

export function listAdminUsers(
  serverUrl: string,
  token: string,
  params?: {
    q?: string
    role?: string
    disabled?: boolean
    sort?: AdminUserSortField
    limit?: number
    offset?: number
  }
): Promise<{ users: AdminUserSummary[]; total: number; server_time: string }> {
  const q = new URLSearchParams()
  if (params?.q) q.set("q", params.q)
  if (params?.role) q.set("role", params.role)
  if (params?.disabled != null) q.set("disabled", String(params.disabled))
  if (params?.sort) q.set("sort", params.sort)
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.offset != null) q.set("offset", String(params.offset))
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson(serverUrl, `/admin/users${qs}`, { token })
}

export function createAdminUser(
  serverUrl: string,
  token: string,
  payload: { email: string; password: string; display_name?: string; role?: "admin" | "member" }
): Promise<AdminUserSummary> {
  return requestJson(serverUrl, "/admin/users", {
    method: "POST",
    token,
    body: JSON.stringify(payload),
  })
}

export function updateAdminUser(
  serverUrl: string,
  token: string,
  userId: string,
  patch: { display_name?: string; role?: "admin" | "member"; disabled?: boolean; password?: string }
): Promise<AdminUserSummary> {
  return requestJson(serverUrl, `/admin/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    token,
    body: JSON.stringify(patch),
  })
}

export function deleteAdminUser(
  serverUrl: string,
  token: string,
  userId: string
): Promise<{ ok: boolean }> {
  return requestJson(serverUrl, `/admin/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    token,
  })
}

export function listAdminDevices(
  serverUrl: string,
  token: string,
  params?: {
    q?: string
    user_id?: string
    mode?: string
    presence?: string
    platform?: string
    limit?: number
    offset?: number
  }
): Promise<{ devices: AdminDeviceSummary[]; total: number; online_total: number; server_time: string }> {
  const q = new URLSearchParams()
  if (params?.q) q.set("q", params.q)
  if (params?.user_id) q.set("user_id", params.user_id)
  if (params?.mode) q.set("mode", params.mode)
  if (params?.presence) q.set("presence", params.presence)
  if (params?.platform) q.set("platform", params.platform)
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.offset != null) q.set("offset", String(params.offset))
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson(serverUrl, `/admin/devices${qs}`, { token })
}

export function deleteAdminDevice(
  serverUrl: string,
  token: string,
  deviceId: string
): Promise<{ ok: boolean }> {
  return requestJson(serverUrl, `/admin/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
    token,
  })
}

export function listAdminAuditLogs(
  serverUrl: string,
  token: string,
  params?: {
    user_id?: string
    q?: string
    action?: string
    device_id?: string
    limit?: number
    offset?: number
  }
): Promise<{ logs: AdminAuditLogEntry[]; total: number }> {
  const q = new URLSearchParams()
  if (params?.user_id) q.set("user_id", params.user_id)
  if (params?.q) q.set("q", params.q)
  if (params?.action) q.set("action", params.action)
  if (params?.device_id) q.set("device_id", params.device_id)
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.offset != null) q.set("offset", String(params.offset))
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson(serverUrl, `/admin/audit-logs${qs}`, { token })
}

export function listAdminDrivePolicies(
  serverUrl: string,
  token: string,
  params?: number | { q?: string; user_id?: string; limit?: number; offset?: number }
): Promise<{ policies: AdminDrivePolicySummary[]; total: number }> {
  const q = new URLSearchParams()
  if (typeof params === "number") {
    q.set("limit", String(params))
  } else if (params) {
    if (params.q) q.set("q", params.q)
    if (params.user_id) q.set("user_id", params.user_id)
    if (params.limit != null) q.set("limit", String(params.limit))
    if (params.offset != null) q.set("offset", String(params.offset))
  } else {
    q.set("limit", "50")
  }
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson(serverUrl, `/admin/drive/policies${qs}`, { token })
}

export function issueClientRouterToken(
  serverUrl: string,
  token: string,
  clientId: string
): Promise<ClientRouterTokenResponse> {
  return requestJson<ClientRouterTokenResponse>(serverUrl, "/auth/router-token", {
    method: "POST",
    token,
    body: JSON.stringify({ client_id: clientId, platform: clientPlatform() }),
  })
}

export function registerDevice(
  serverUrl: string,
  token: string,
  payload: {
    name: string
    platform: DevicePlatform
    mode_hint?: DeviceMode
    connector_version?: string
  }
): Promise<RegisterDeviceResponse> {
  return requestJson<RegisterDeviceResponse>(serverUrl, "/devices/register", {
    method: "POST",
    token,
    body: JSON.stringify(payload),
  })
}

/** `POST /devices/router-token`: the device secret itself is the credential (no Bearer). */
export function issueDeviceRouterToken(
  serverUrl: string,
  payload: { device_id: string; device_secret: string }
): Promise<DeviceRouterTokenResponse> {
  return requestJson<DeviceRouterTokenResponse>(serverUrl, "/devices/router-token", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

// ---------------------------------------------------------------------------
// Cloud Drive (/drive/* & /admin/drive/policies/*)
// ---------------------------------------------------------------------------

export function fetchDriveQuota(serverUrl: string, token: string): Promise<DriveQuotaView> {
  return requestJson<DriveQuotaView>(serverUrl, "/drive/quota", { token, cache: "no-store" })
}

export function listDriveFiles(
  serverUrl: string,
  token: string,
  params?: { purpose?: DrivePurpose; vfs_prefix?: string; limit?: number; offset?: number }
): Promise<{ files: DriveFileView[]; quota: DriveQuotaView }> {
  const q = new URLSearchParams()
  if (params?.purpose) q.set("purpose", params.purpose)
  if (params?.vfs_prefix) q.set("vfs_prefix", params.vfs_prefix)
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.offset != null) q.set("offset", String(params.offset))
  const qs = q.toString() ? `?${q.toString()}` : ""
  return requestJson<{ files: DriveFileView[]; quota: DriveQuotaView }>(
    serverUrl,
    `/drive/files${qs}`,
    { token }
  )
}

export function createDriveUpload(
  serverUrl: string,
  token: string,
  payload: {
    purpose: DrivePurpose
    size_bytes: number
    sha256: string
    filename?: string | null
    mime_type?: string | null
    vfs_path?: string | null
    /** Full target path (plaintext transfer uploads only); `folder` picks just the folder. */
    path?: string | null
    folder?: string | null
    on_conflict?: DriveConflictPolicy | null
    ttl_seconds?: number | null
    encryption_mode?: DriveEncryptionMode
    encryption_nonce?: string | null
    encryption_key_version?: number | null
    encrypted_meta?: string | null
    source_kind?: DriveTransferSourceKind | null
    source_device_id?: string | null
    source_device_name?: string | null
    source_path?: string | null
  }
): Promise<{ file: DriveFileView; upload: PresignedHttpTarget }> {
  return requestJson<{ file: DriveFileView; upload: PresignedHttpTarget }>(
    serverUrl,
    "/drive/uploads",
    {
      method: "POST",
      token,
      body: JSON.stringify(payload),
    }
  )
}

export function reportDriveUploadProgress(
  serverUrl: string,
  token: string,
  fileId: string,
  payload: {
    phase?: DriveTransferProgressPhase
    transferred_bytes: number
    total_bytes?: number
    bytes_per_second?: number | null
  },
  signal?: AbortSignal
): Promise<DriveTransferTaskView> {
  return requestJson<DriveTransferTaskView>(
    serverUrl,
    `/drive/uploads/${encodeURIComponent(fileId)}/progress`,
    {
      method: "POST",
      token,
      signal,
      body: JSON.stringify({
        phase: payload.phase ?? "uploading",
        transferred_bytes: Math.max(0, Math.floor(payload.transferred_bytes)),
        ...(payload.total_bytes !== undefined ? { total_bytes: Math.max(0, Math.floor(payload.total_bytes)) } : {}),
        ...(payload.bytes_per_second !== undefined && payload.bytes_per_second !== null
          ? { bytes_per_second: Math.max(0, Math.floor(payload.bytes_per_second)) }
          : {}),
      }),
    }
  )
}

export function listDriveTransfers(
  serverUrl: string,
  token: string
): Promise<ListDriveTransfersResponse> {
  return requestJson<ListDriveTransfersResponse>(serverUrl, "/drive/transfers", { token })
}

export function dismissDriveTransfer(
  serverUrl: string,
  token: string,
  fileId: string
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(serverUrl, `/drive/transfers/${encodeURIComponent(fileId)}`, {
    method: "DELETE",
    token,
  })
}

export function clearFinishedDriveTransfers(
  serverUrl: string,
  token: string
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(serverUrl, "/drive/transfers", {
    method: "DELETE",
    token,
  })
}

/**
 * Subscribe to `GET /drive/transfers/events` SSE over fetch (carries Authorization Bearer header).
 */
export async function streamDriveTransferEvents(
  serverUrl: string,
  token: string,
  onEvent: (ev: DriveTransferSseEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const targetUrl = `${normalizeServerUrl(serverUrl)}/drive/transfers/events`
  await ensureDesktopAllowedOrigin(targetUrl)
  const res = await fetch(controlFetchUrl(targetUrl), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "text/event-stream",
    },
    signal,
  })
  if (!res.ok || !res.body) {
    throw new ControlApiError(res.status, "sse_failed", `Drive transfer SSE stream failed (${res.status})`)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let currentEvent = "message"
  let dataLines: string[] = []

  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener("abort", onAbort, { once: true })

  const flush = () => {
    if (!dataLines.length) {
      currentEvent = "message"
      return
    }
    const raw = dataLines.join("\n")
    const ev = currentEvent
    currentEvent = "message"
    dataLines = []
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== "object") return
      if (ev === "upsert" || ev === "remove" || ev === "cleared") {
        onEvent({ event: ev, data: parsed } as DriveTransferSseEvent)
      }
    } catch {
      // ignore malformed frames
    }
  }

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (line === "") {
          flush()
        } else if (line.startsWith(":")) {
          // comment / heartbeat
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim())
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort)
    await reader.cancel().catch(() => undefined)
  }
}

export function completeDriveUpload(
  serverUrl: string,
  token: string,
  fileId: string,
  etag?: string | null,
  /** Retry a completion that hit 409 drive_path_conflict with another policy. */
  onConflict?: DriveConflictPolicy | null
): Promise<DriveFileView> {
  return requestJson<DriveFileView>(serverUrl, `/drive/files/${encodeURIComponent(fileId)}/complete`, {
    method: "POST",
    token,
    body: JSON.stringify({ ...(etag ? { etag } : {}), ...(onConflict ? { on_conflict: onConflict } : {}) }),
  })
}

export function fetchDriveDownloadUrl(
  serverUrl: string,
  token: string,
  fileId: string
): Promise<{ file: DriveFileView; download: PresignedHttpTarget }> {
  return requestJson<{ file: DriveFileView; download: PresignedHttpTarget }>(
    serverUrl,
    `/drive/files/${encodeURIComponent(fileId)}/download-url`,
    { token }
  )
}

export function listDriveShareLinks(
  serverUrl: string,
  token: string,
  fileId: string
): Promise<ListDriveShareLinksResponse> {
  return requestJson<ListDriveShareLinksResponse>(
    serverUrl,
    `/drive/files/${encodeURIComponent(fileId)}/share-links`,
    { token }
  )
}

export function createDriveShareLink(
  serverUrl: string,
  token: string,
  fileId: string,
  opts?: { expiresInSeconds?: number | null }
): Promise<DriveShareLinkView> {
  const body =
    opts?.expiresInSeconds != null ? { expires_in_seconds: opts.expiresInSeconds } : {}
  return requestJson<DriveShareLinkView>(
    serverUrl,
    `/drive/files/${encodeURIComponent(fileId)}/share-links`,
    {
      method: "POST",
      token,
      body: JSON.stringify(body),
    }
  )
}

export function revokeDriveShareLink(
  serverUrl: string,
  token: string,
  fileId: string,
  linkId: string
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(
    serverUrl,
    `/drive/files/${encodeURIComponent(fileId)}/share-links/${encodeURIComponent(linkId)}`,
    {
      method: "DELETE",
      token,
    }
  )
}

export function deleteDriveFile(
  serverUrl: string,
  token: string,
  fileId: string,
  opts?: { reason?: "cancelled" | "failed"; error?: string }
): Promise<{ ok: boolean }> {
  const qs = new URLSearchParams()
  if (opts?.reason) qs.set("reason", opts.reason)
  if (opts?.error) qs.set("error", opts.error.slice(0, 500))
  const suffix = qs.toString() ? `?${qs.toString()}` : ""
  return requestJson<{ ok: boolean }>(serverUrl, `/drive/files/${encodeURIComponent(fileId)}${suffix}`, {
    method: "DELETE",
    token,
  })
}

/** Subfolders and live files directly inside `path` (`GET /drive/entries`). */
export function listDriveEntries(
  serverUrl: string,
  token: string,
  path = "/",
  params?: { limit?: number; offset?: number }
): Promise<DriveEntriesResponse> {
  const q = new URLSearchParams({ path })
  if (params?.limit != null) q.set("limit", String(params.limit))
  if (params?.offset != null) q.set("offset", String(params.offset))
  return requestJson<DriveEntriesResponse>(serverUrl, `/drive/entries?${q.toString()}`, { token })
}

/** Create a folder and any missing parents (`POST /drive/folders`). */
export function createDriveFolder(
  serverUrl: string,
  token: string,
  path: string,
  options?: { existOk?: boolean }
): Promise<DriveFolderView> {
  return requestJson<DriveFolderView>(serverUrl, "/drive/folders", {
    method: "POST",
    token,
    body: JSON.stringify({ path, ...(options?.existOk ? { exist_ok: true } : {}) }),
  })
}

/** Rename and/or move a file to the full path `path` (`PATCH /drive/files/{id}`). */
export function moveDriveFile(
  serverUrl: string,
  token: string,
  fileId: string,
  path: string
): Promise<DriveFileView> {
  return requestJson<DriveFileView>(serverUrl, `/drive/files/${encodeURIComponent(fileId)}`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ path }),
  })
}

/** Rename and/or move a folder with everything in it (`PATCH /drive/folders/{id}`). */
export function moveDriveFolder(
  serverUrl: string,
  token: string,
  folderId: string,
  path: string
): Promise<DriveFolderMoveResponse> {
  return requestJson<DriveFolderMoveResponse>(serverUrl, `/drive/folders/${encodeURIComponent(folderId)}`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ path }),
  })
}

/** Delete a folder and everything in it (`DELETE /drive/folders/{id}`). */
export function deleteDriveFolder(
  serverUrl: string,
  token: string,
  folderId: string
): Promise<DriveFolderDeleteResponse> {
  return requestJson<DriveFolderDeleteResponse>(serverUrl, `/drive/folders/${encodeURIComponent(folderId)}`, {
    method: "DELETE",
    token,
  })
}

/** Resolve a drive path or a `drive:/…` reference to the file or folder it names (`GET /drive/resolve`). */
export function resolveDrivePath(
  serverUrl: string,
  token: string,
  target: { path: string } | { ref: string }
): Promise<DriveResolveResponse> {
  const q = new URLSearchParams("ref" in target ? { ref: target.ref } : { path: target.path })
  return requestJson<DriveResolveResponse>(serverUrl, `/drive/resolve?${q.toString()}`, { token })
}

export function fetchAdminDrivePolicy(
  serverUrl: string,
  token: string,
  targetUserId: string
): Promise<AdminDrivePolicyResponse> {
  return requestJson<AdminDrivePolicyResponse>(
    serverUrl,
    `/admin/drive/policies/${encodeURIComponent(targetUserId)}`,
    { token }
  )
}

export function updateAdminDrivePolicy(
  serverUrl: string,
  token: string,
  targetUserId: string,
  payload: {
    quota_bytes?: number | null
    max_file_bytes?: number | null
    default_ttl_seconds?: number | null
    max_ttl_seconds?: number | null
  }
): Promise<AdminDrivePolicyResponse> {
  return requestJson<AdminDrivePolicyResponse>(
    serverUrl,
    `/admin/drive/policies/${encodeURIComponent(targetUserId)}`,
    {
      method: "PUT",
      token,
      body: JSON.stringify(payload),
    }
  )
}

export function deleteAdminDrivePolicy(
  serverUrl: string,
  token: string,
  targetUserId: string
): Promise<AdminDrivePolicyResponse> {
  return requestJson<AdminDrivePolicyResponse>(
    serverUrl,
    `/admin/drive/policies/${encodeURIComponent(targetUserId)}`,
    {
      method: "DELETE",
      token,
    }
  )
}

// ---------------------------------------------------------------------------
// Portable Assistant (/assistant/*)
// ---------------------------------------------------------------------------

export function listAssistantConversations(
  serverUrl: string,
  token: string,
  options?: { signal?: AbortSignal }
): Promise<ListAssistantConversationsResponse> {
  return requestJson<ListAssistantConversationsResponse>(serverUrl, "/assistant/conversations", {
    token,
    signal: options?.signal,
  })
}

export function getAssistantConversation(
  serverUrl: string,
  token: string,
  conversationId: string,
  options?: { signal?: AbortSignal }
): Promise<AssistantConversationDetail> {
  return requestJson<AssistantConversationDetail>(
    serverUrl,
    `/assistant/conversations/${encodeURIComponent(conversationId)}`,
    { token, signal: options?.signal }
  )
}

export function putAssistantConversation(
  serverUrl: string,
  token: string,
  conversationId: string,
  body: Record<string, unknown>,
  options?: { signal?: AbortSignal }
): Promise<AssistantConversationMeta> {
  return requestJson<AssistantConversationMeta>(
    serverUrl,
    `/assistant/conversations/${encodeURIComponent(conversationId)}`,
    {
      method: "PUT",
      token,
      body: JSON.stringify(body),
      signal: options?.signal,
    }
  )
}

export function deleteAssistantConversation(
  serverUrl: string,
  token: string,
  conversationId: string,
  device: string,
  options?: { signal?: AbortSignal }
): Promise<{ ok: boolean }> {
  const qs = device ? `?device=${encodeURIComponent(device)}` : ""
  return requestJson<{ ok: boolean }>(
    serverUrl,
    `/assistant/conversations/${encodeURIComponent(conversationId)}${qs}`,
    {
      method: "DELETE",
      token,
      signal: options?.signal,
    }
  )
}

export function fetchAssistantEncryption(
  serverUrl: string,
  token: string
): Promise<AssistantEncryptionStatusResponse> {
  return requestJson<AssistantEncryptionStatusResponse>(serverUrl, "/assistant/encryption", {
    token,
  })
}

export function putAssistantKeyEnvelope(
  serverUrl: string,
  token: string,
  payload: {
    kdf: "pbkdf2-sha256" | "argon2id"
    kdf_params: Record<string, number | string>
    salt: string
    wrap_alg?: "AES-256-GCM"
    wrap_nonce?: string | null
    wrapped_dek: string
    expected_version?: number | null
    device?: string | null
  }
): Promise<AssistantEncryptionStatusResponse> {
  return requestJson<AssistantEncryptionStatusResponse>(serverUrl, "/assistant/encryption", {
    method: "PUT",
    token,
    body: JSON.stringify({ wrap_alg: "AES-256-GCM", ...payload }),
  })
}

export function resetAssistantEncryption(
  serverUrl: string,
  token: string,
  payload: {
    confirm_wipe: boolean
    new_envelope?: Omit<AssistantKeyEnvelopeView, "key_version" | "dek_epoch" | "created_at" | "updated_at"> | null
    wipe_drive_vfs?: boolean
    device?: string | null
  }
): Promise<{
  enabled: boolean
  envelope: AssistantKeyEnvelopeView | null
  wiped_conversations: number
  wiped_drive_files: number
  wiped_providers?: number
}> {
  return requestJson(serverUrl, "/assistant/encryption/reset", {
    method: "POST",
    token,
    body: JSON.stringify(payload),
  })
}

export function deleteAssistantEncryption(
  serverUrl: string,
  token: string,
  confirmWipe: boolean
): Promise<{
  enabled: boolean
  envelope: AssistantKeyEnvelopeView | null
  wiped_conversations: number
  wiped_drive_files: number
  wiped_providers?: number
}> {
  return requestJson(
    serverUrl,
    `/assistant/encryption?confirm_wipe=${confirmWipe ? "true" : "false"}`,
    {
      method: "DELETE",
      token,
    }
  )
}

export function listUserProviders(
  serverUrl: string,
  token: string
): Promise<ListUserProvidersResponse> {
  return requestJson<ListUserProvidersResponse>(serverUrl, "/providers", { token })
}

export function putUserProvider(
  serverUrl: string,
  token: string,
  providerId: string,
  payload: Record<string, unknown>
): Promise<UserProviderRecordView> {
  return requestJson<UserProviderRecordView>(
    serverUrl,
    `/providers/${encodeURIComponent(providerId)}`,
    {
      method: "PUT",
      token,
      body: JSON.stringify(payload),
    }
  )
}

export function deleteUserProvider(
  serverUrl: string,
  token: string,
  providerId: string,
  options?: { device?: string; updatedAt?: number }
): Promise<{ ok: boolean }> {
  const params = new URLSearchParams()
  if (options?.device) params.set("device", options.device)
  if (options?.updatedAt !== undefined) params.set("updated_at", String(options.updatedAt))
  const qs = params.toString() ? `?${params.toString()}` : ""
  return requestJson<{ ok: boolean }>(
    serverUrl,
    `/providers/${encodeURIComponent(providerId)}${qs}`,
    {
      method: "DELETE",
      token,
    }
  )
}

export function fetchAssistantTokens(
  serverUrl: string,
  token: string
): Promise<AssistantTokensView> {
  return requestJson<AssistantTokensView>(serverUrl, "/assistant/tokens", { token })
}

export function fetchAssistantTokensBalance(
  serverUrl: string,
  token: string
): Promise<AssistantTokensBalanceView> {
  return requestJson<AssistantTokensBalanceView>(serverUrl, "/assistant/tokens/balance", { token })
}

export function putAssistantTokens(
  serverUrl: string,
  token: string,
  payload: { key: string; refresh?: string | null; tokens_url?: string | null }
): Promise<AssistantTokensView> {
  return requestJson<AssistantTokensView>(serverUrl, "/assistant/tokens", {
    method: "PUT",
    token,
    body: JSON.stringify(payload),
  })
}

export function putAssistantTokensOverrides(
  serverUrl: string,
  token: string,
  payload: TokensModelOverrides
): Promise<AssistantTokensView> {
  return requestJson<AssistantTokensView>(serverUrl, "/assistant/tokens/overrides", {
    method: "PUT",
    token,
    body: JSON.stringify(payload),
  })
}

export function deleteAssistantTokens(
  serverUrl: string,
  token: string,
  keyHash?: string
): Promise<{ connected: boolean; removed: boolean }> {
  const qs = keyHash ? `?key_hash=${encodeURIComponent(keyHash)}` : ""
  return requestJson<{ connected: boolean; removed: boolean }>(
    serverUrl,
    `/assistant/tokens${qs}`,
    {
      method: "DELETE",
      token,
    }
  )
}

export function startAssistantTokensDevice(
  serverUrl: string,
  token: string,
  payload: { tokens_url?: string | null },
  signal?: AbortSignal
): Promise<AssistantTokensDeviceStartView> {
  return requestJson<AssistantTokensDeviceStartView>(serverUrl, "/assistant/tokens/device/start", {
    method: "POST",
    token,
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  })
}

export function pollAssistantTokensDevice(
  serverUrl: string,
  token: string,
  payload: { tokens_url: string; device_code: string; interval?: number | null },
  signal?: AbortSignal
): Promise<AssistantTokensDevicePollView> {
  return requestJson<AssistantTokensDevicePollView>(serverUrl, "/assistant/tokens/device/poll", {
    method: "POST",
    token,
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  })
}

export interface AssistantSseMessage {
  event: string
  data: Record<string, unknown>
}

/**
 * Subscribe to `GET /assistant/events` SSE over fetch (carries Authorization Bearer header).
 */
export async function streamAssistantEvents(
  serverUrl: string,
  token: string,
  onEvent: (msg: AssistantSseMessage) => void,
  signal: AbortSignal
): Promise<void> {
  const targetUrl = `${normalizeServerUrl(serverUrl)}/assistant/events`
  await ensureDesktopAllowedOrigin(targetUrl)
  const res = await fetch(controlFetchUrl(targetUrl), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "text/event-stream",
    },
    signal,
  })
  if (!res.ok || !res.body) {
    throw new ControlApiError(res.status, "sse_failed", `SSE stream failed (${res.status})`)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let currentEvent = "message"
  let dataLines: string[] = []

  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener("abort", onAbort, { once: true })

  const flush = () => {
    if (!dataLines.length) {
      currentEvent = "message"
      return
    }
    const raw = dataLines.join("\n")
    const ev = currentEvent
    currentEvent = "message"
    dataLines = []
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === "object") {
        onEvent({ event: ev, data: parsed as Record<string, unknown> })
      }
    } catch {
      // ignore malformed frames
    }
  }

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (line === "") {
          flush()
        } else if (line.startsWith(":")) {
          // comment / heartbeat
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim())
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort)
    await reader.cancel().catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// MCP Grants & One-click Built-in Assistant AA `/mcp` Mount
// ---------------------------------------------------------------------------

export async function listMcpGrants(serverUrl: string, token: string): Promise<McpGrantView[]> {
  const res = await requestJson<{ grants: McpGrantView[] }>(serverUrl, "/mcp/grants", { token })
  return res.grants
}

export function revokeMcpGrant(
  serverUrl: string,
  token: string,
  grantId: string
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(serverUrl, `/mcp/grants/${encodeURIComponent(grantId)}`, {
    method: "DELETE",
    token,
  })
}

/** Consent preview for an external MCP client's authorization request (`GET /oauth/authorize`). */
export function fetchMcpConsentPreview(
  serverUrl: string,
  token: string,
  params: { clientId: string; redirectUri: string; scopes: string[] }
): Promise<McpConsentPreview> {
  const query = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    scope: params.scopes.join(" "),
  })
  return requestJson<McpConsentPreview>(serverUrl, `/oauth/authorize?${query.toString()}`, { token })
}

/** Approve an external MCP client's authorization request (`POST /oauth/authorize`). */
export function approveMcpAuthorization(
  serverUrl: string,
  token: string,
  params: {
    clientId: string
    redirectUri: string
    codeChallenge: string
    codeChallengeMethod: "S256"
    state: string | null
    scopes: McpScope[]
    deviceIds: string[]
  }
): Promise<McpAuthorizeApproveResponse> {
  return requestJson<McpAuthorizeApproveResponse>(serverUrl, "/oauth/authorize", {
    method: "POST",
    token,
    body: JSON.stringify({
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      code_challenge_method: params.codeChallengeMethod,
      state: params.state,
      scopes: params.scopes,
      device_ids: params.deviceIds,
    }),
  })
}

function randomBase64Url(numBytes = 32): string {
  const bytes = new Uint8Array(numBytes)
  crypto.getRandomValues(bytes)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/**
 * Provision a scoped MCP Bearer token (`aamcp_...`) for the built-in Portable Assistant
 * to mount AA's own `/mcp` endpoint (respecting normal-device + allow_mcp + explicit scopes).
 */
export async function provisionBuiltInAssistantMcpToken(
  serverUrl: string,
  userToken: string,
  options: { scopes: McpScope[]; deviceIds: string[]; clientName?: string }
): Promise<{ accessToken: string; mcpUrl: string; clientId: string; expiresIn: number }> {
  const base = normalizeServerUrl(serverUrl)
  const redirectUri = "https://agents-anywhere.local/assistant-mcp"
  const reg = await requestJson<{ client_id: string }>(base, "/oauth/register", {
    method: "POST",
    body: JSON.stringify({
      client_name: options.clientName ?? "AA Portable Assistant",
      redirect_uris: [redirectUri],
    }),
  })
  const verifier = randomBase64Url(32)
  const challenge = await sha256Base64Url(verifier)
  const approved = await requestJson<{ code: string }>(base, "/oauth/authorize", {
    method: "POST",
    token: userToken,
    body: JSON.stringify({
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scopes: options.scopes,
      device_ids: options.deviceIds,
    }),
  })
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: reg.client_id,
    code: approved.code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  })
  const tokRes = await fetch(controlFetchUrl(`${base}/oauth/token`), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  })
  const tokJson = (await tokRes.json().catch(() => null)) as {
    access_token?: string
    expires_in?: number
    error?: string
  } | null
  if (!tokRes.ok || !tokJson?.access_token) {
    throw new ControlApiError(
      tokRes.status,
      tokJson?.error ?? "mcp_token_exchange_failed",
      "Failed to provision built-in AA MCP token"
    )
  }
  const expiresIn =
    typeof tokJson.expires_in === "number" && Number.isFinite(tokJson.expires_in) && tokJson.expires_in > 0
      ? tokJson.expires_in
      : 3600
  return {
    accessToken: tokJson.access_token,
    mcpUrl: `${base}/mcp`,
    clientId: reg.client_id,
    expiresIn,
  }
}

// ---------------------------------------------------------------------------
// Web Push (VAPID public key & browser subscription management)
// ---------------------------------------------------------------------------

export interface WebPushVapidKeyView {
  enabled: boolean
  public_key: string | null
}

export interface WebPushSubscriptionInput {
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
}

export async function fetchWebPushVapidKey(serverUrl: string): Promise<WebPushVapidKeyView> {
  return requestJson<WebPushVapidKeyView>(serverUrl, "/push/vapid-public-key", {
    method: "GET",
  })
}

export async function putWebPushSubscription(
  serverUrl: string,
  token: string,
  payload: {
    client_id: string
    label?: string
    subscription: WebPushSubscriptionInput
  }
): Promise<{ ok: true; client_id: string; subscription_version?: string | null }> {
  return requestJson<{ ok: true; client_id: string; subscription_version?: string | null }>(
    serverUrl,
    "/push/subscription",
    {
      method: "PUT",
      token,
      body: JSON.stringify(payload),
    }
  )
}

export async function deleteWebPushSubscription(
  serverUrl: string,
  token: string,
  clientId: string,
  options?: { subscriptionVersion?: string | null }
): Promise<{ ok: true; removed: boolean }> {
  const qs = new URLSearchParams({ client_id: clientId })
  const version = options?.subscriptionVersion?.trim()
  if (version) qs.set("subscription_version", version)
  return requestJson<{ ok: true; removed: boolean }>(
    serverUrl,
    `/push/subscription?${qs.toString()}`,
    {
      method: "DELETE",
      token,
    }
  )
}

export type { PushPreferencesView, PutPushPreferencesRequest }

function hasExtendedPushPrefFields(payload: PutPushPreferencesRequest): boolean {
  return (
    payload.notify_on_approval !== undefined ||
    payload.notify_on_question !== undefined ||
    payload.notify_on_complete !== undefined ||
    payload.notify_on_error !== undefined ||
    payload.notify_sound !== undefined
  )
}

/**
 * Fetch account-wide push notification preferences (`GET /push/preferences`).
 * Returns `null` when the connected control plane does not implement this endpoint yet (404/405).
 */
export async function fetchPushPreferences(
  serverUrl: string,
  token: string
): Promise<PushPreferencesView | null> {
  try {
    return await requestJson<PushPreferencesView>(serverUrl, "/push/preferences", {
      method: "GET",
      token,
    })
  } catch (err) {
    if (err instanceof ControlApiError && (err.status === 404 || err.status === 405)) {
      return null
    }
    throw err
  }
}

export const getPushPreferences = fetchPushPreferences

/**
 * Update account-wide push notification preferences (`PUT /push/preferences`).
 * - Returns `null` when the connected control plane does not implement this endpoint yet (404/405).
 * - Gracefully degrades on older servers returning 422 for extended category fields by stripping
 *   the new fields and retrying once with `notify_shared_activity` (when present) or returning `null`.
 */
export async function updatePushPreferences(
  serverUrl: string,
  token: string,
  payload: PutPushPreferencesRequest
): Promise<PushPreferencesView | null> {
  try {
    return await requestJson<PushPreferencesView>(serverUrl, "/push/preferences", {
      method: "PUT",
      token,
      body: JSON.stringify(payload),
    })
  } catch (err) {
    if (err instanceof ControlApiError && (err.status === 404 || err.status === 405)) {
      return null
    }
    if (
      err instanceof ControlApiError &&
      err.status === 422 &&
      hasExtendedPushPrefFields(payload)
    ) {
      if (payload.notify_shared_activity === undefined) {
        return null
      }
      try {
        return await requestJson<PushPreferencesView>(serverUrl, "/push/preferences", {
          method: "PUT",
          token,
          body: JSON.stringify({
            notify_shared_activity: payload.notify_shared_activity,
          }),
        })
      } catch (retryErr) {
        if (
          retryErr instanceof ControlApiError &&
          (retryErr.status === 404 || retryErr.status === 405)
        ) {
          return null
        }
        throw retryErr
      }
    }
    throw err
  }
}

export const putPushPreferences = updatePushPreferences

// ---------------------------------------------------------------------------
// Device Sharing (`/devices/{id}/shares*`, `/shares/invites/*`)
// ---------------------------------------------------------------------------

export async function listDeviceShares(
  serverUrl: string,
  token: string,
  deviceId: string
): Promise<DeviceSharesListResponse> {
  return requestJson<DeviceSharesListResponse>(
    serverUrl,
    `/devices/${encodeURIComponent(deviceId)}/shares`,
    { method: "GET", token }
  )
}

export async function createDeviceShareInvite(
  serverUrl: string,
  token: string,
  deviceId: string,
  req: CreateShareInviteRequest
): Promise<CreateShareInviteResponse> {
  return requestJson<CreateShareInviteResponse>(
    serverUrl,
    `/devices/${encodeURIComponent(deviceId)}/shares/invites`,
    { method: "POST", token, body: JSON.stringify(req) }
  )
}

export async function revokeDeviceShareInvite(
  serverUrl: string,
  token: string,
  deviceId: string,
  inviteId: string
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(
    serverUrl,
    `/devices/${encodeURIComponent(deviceId)}/shares/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE", token }
  )
}

export async function revokeDeviceShare(
  serverUrl: string,
  token: string,
  deviceId: string,
  shareId: string
): Promise<RevokeShareResponse> {
  return requestJson<RevokeShareResponse>(
    serverUrl,
    `/devices/${encodeURIComponent(deviceId)}/shares/${encodeURIComponent(shareId)}`,
    { method: "DELETE", token }
  )
}

export async function leaveSharedDevice(
  serverUrl: string,
  token: string,
  deviceId: string
): Promise<RevokeShareResponse> {
  return requestJson<RevokeShareResponse>(
    serverUrl,
    `/devices/${encodeURIComponent(deviceId)}/shares/me`,
    { method: "DELETE", token }
  )
}

export async function previewShareInvite(
  serverUrl: string,
  token: string,
  inviteToken: string
): Promise<ShareInvitePreviewResponse> {
  return requestJson<ShareInvitePreviewResponse>(
    serverUrl,
    `/shares/invites/${encodeURIComponent(inviteToken)}`,
    { method: "GET", token }
  )
}

export async function acceptShareInvite(
  serverUrl: string,
  token: string,
  inviteToken: string
): Promise<AcceptShareInviteResponse> {
  return requestJson<AcceptShareInviteResponse>(
    serverUrl,
    `/shares/invites/${encodeURIComponent(inviteToken)}/accept`,
    { method: "POST", token }
  )
}
