// Client-side anonymous telemetry & diagnostics reporter for Web & Desktop (`web-v3`).
//
// Strictly aligned 1:1 with `contracts/aa-v3/telemetry.json`:
// - Monthly UTC-rotating random `anon_id` (`aa.telemetry.anon_id`, 32 lowercase hex chars).
// - Local browser toggle (`aa.telemetry.enabled`, default `true`); Desktop follows local Connector setting.
// - Never runs inside mobile-embed WebView (native iOS/Android owns client telemetry).
// - Zero `Authorization` header, `credentials: "omit"`, zero PII or forbidden fields.
// - Uses `fetchLater()` + `AbortController` + `activateAfter` when available, falling back cleanly to
//   debounced timer + `visibilitychange` + `fetch(..., { keepalive: true, credentials: "omit", priority: "low" })`
//   (never uses `unload`, preserving bfcache).

import { extractHostnameFromUrl, resolveAppChannel } from "@/lib/channel"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { COMPILED_APP_VERSION } from "@/lib/generated/changelog"
import {
  controlFetchUrl,
  ensureDesktopAllowedOrigin,
  getDesktopBridge,
  isDesktopApp,
} from "@/lib/platform/desktop"
import { mobileEmbedExport } from "@/lib/platform/export-params"

export const TELEMETRY_CONTRACT_VERSION = 1 as const
export const TELEMETRY_ENDPOINT_PATH = "/telemetry/batch"
export const MAX_EVENTS_PER_BATCH = 50
export const MAX_COUNT_PER_EVENT = 10_000
export const TELEMETRY_ANON_ID_STORAGE_KEY = "aa.telemetry.anon_id"
export const TELEMETRY_ENABLED_STORAGE_KEY = "aa.telemetry.enabled"
export const TELEMETRY_LAST_ACTIVE_STORAGE_KEY = "aa.telemetry.last_active_at"

const ACTIVE_DEDUPE_WINDOW_MS = 6 * 60 * 60 * 1000
const DEFAULT_BATCH_WINDOW_MS = 10_000

const ANON_ID_RE = /^[0-9a-f]{32}$/
const SAFE_SHORT_VERSION_RE = /^[A-Za-z0-9._+\- ]{1,32}$/

export type TelemetryChannel = "release" | "beta" | "alpha"
export type TelemetryClientPlatform = "desktop" | "web"
export type TelemetryFormFactor = "desktop" | "phone" | "tablet" | "foldable" | "server" | "unknown"
export type TelemetryLatencyBucket = "<300ms" | "300ms-1s" | "1-3s" | ">3s"
export type TelemetryTurnBucket = "1" | "2-5" | "6-20" | "21+"
export type TelemetryConnectionType = "cloud" | "lan" | "lan_relay" | "local"
export type TelemetryOutcome = "ok" | "error"
export type TelemetryErrorModule =
  | "webview"
  | "ui"
  | "mesh"
  | "terminal"
  | "storage"
  | "push"
  | "updater"
  | "other"

export const BUILTIN_AGENT_IDS = [
  "claude",
  "codex",
  "codex-native",
  "antigravity",
  "antigravity-acp",
  "pi",
  "dsh",
  "workbuddy",
  "opencode",
  "gemini",
  "aider",
  "cline",
  "goose",
  "qwen",
  "kiro",
  "cursor",
  "amp",
  "factory",
  "junie",
] as const

export const FALLBACK_AGENT_ID = "custom" as const
const BUILTIN_AGENT_ID_SET = new Set<string>(BUILTIN_AGENT_IDS)

export const TELEMETRY_ERROR_CODES = [
  "timeout",
  "offline",
  "network",
  "auth_expired",
  "permission_denied",
  "not_found",
  "already_running",
  "brew_conflict",
  "npm_failed",
  "rate_limited",
  "steer_no_active_turn",
  "e2e_handshake_failed",
  "webview_crash",
  "unhandled_exception",
  "cancelled",
  "unknown",
] as const

export type TelemetryErrorCode = (typeof TELEMETRY_ERROR_CODES)[number]
export const FALLBACK_ERROR_CODE: TelemetryErrorCode = "unknown"
const TELEMETRY_ERROR_CODE_SET = new Set<string>(TELEMETRY_ERROR_CODES)

export const TELEMETRY_FEATURES = [
  "terminal",
  "files",
  "git_diff",
  "side_browser",
  "port_preview",
  "rewind",
  "fork",
  "steer",
  "export_context",
  "mentions",
  "voice_input",
  "attachments",
  "orches_local",
  "orches_cloud",
  "push_notifications",
  "live_activity",
  "lan_pairing",
  "device_share",
] as const

export type TelemetryFeature = (typeof TELEMETRY_FEATURES)[number]
const TELEMETRY_FEATURE_SET = new Set<string>(TELEMETRY_FEATURES)

const CONNECTION_TYPE_SET = new Set<string>(["cloud", "lan", "lan_relay", "local"])
const OUTCOME_SET = new Set<string>(["ok", "error"])
const ERROR_MODULE_SET = new Set<string>([
  "webview",
  "ui",
  "mesh",
  "terminal",
  "storage",
  "push",
  "updater",
  "other",
])
const LATENCY_BUCKET_SET = new Set<string>(["<300ms", "300ms-1s", "1-3s", ">3s"])

export const FORBIDDEN_FIELDS = [
  "user_id",
  "email",
  "device_id",
  "device_name",
  "hostname",
  "session_id",
  "prompt",
  "message",
  "content",
  "title",
  "cwd",
  "path",
  "repo",
  "command",
  "api_key",
  "token",
  "ip",
] as const

const FORBIDDEN_FIELD_SET = new Set<string>(FORBIDDEN_FIELDS)
const ENV_OPT_OUT_AA_TELEMETRY = new Set(["0", "false", "off", "no"])
const ENV_OPT_OUT_DO_NOT_TRACK = new Set(["1", "true"])

export type TelemetryEventName =
  | "client.active"
  | "feature.used"
  | "connection.result"
  | "client.error"

export interface TelemetryEventItem {
  name: TelemetryEventName
  count: number
  dims: Record<string, string>
}

export interface TelemetryBatchPayload {
  schema_version: 1
  anon_id: string
  channel: TelemetryChannel
  platform: TelemetryClientPlatform
  app_version: string
  os_version: string
  webview_major: null
  form_factor: TelemetryFormFactor
  events: TelemetryEventItem[]
}

export interface FetchLaterResultLike {
  readonly activated: boolean
}

export type FetchLaterInit = RequestInit & {
  activateAfter?: number
}

export type FetchLaterFn = (input: RequestInfo | URL, init?: FetchLaterInit) => FetchLaterResultLike

type PriorityRequestInit = RequestInit & {
  priority?: "high" | "low" | "auto"
}

export interface ClientTelemetryConfig {
  serverUrl: string | null
  enabled: boolean
  channel?: TelemetryChannel
  platform?: TelemetryClientPlatform
  appVersion?: string
  osVersion?: string
  formFactor?: TelemetryFormFactor
  isMobileEmbed?: boolean
}

// ── SSOT Pure Helpers ──

export function normalizeAgentId(raw: unknown): string {
  if (typeof raw !== "string") return FALLBACK_AGENT_ID
  const cleaned = raw.trim().toLowerCase()
  return BUILTIN_AGENT_ID_SET.has(cleaned) ? cleaned : FALLBACK_AGENT_ID
}

export function normalizeErrorCode(raw: unknown): TelemetryErrorCode {
  if (typeof raw !== "string") return FALLBACK_ERROR_CODE
  const cleaned = raw.trim().toLowerCase()
  return TELEMETRY_ERROR_CODE_SET.has(cleaned)
    ? (cleaned as TelemetryErrorCode)
    : FALLBACK_ERROR_CODE
}

export function bucketLatencyMs(ms: number): TelemetryLatencyBucket {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (safe < 300) return "<300ms"
  if (safe < 1000) return "300ms-1s"
  if (safe < 3000) return "1-3s"
  return ">3s"
}

export function bucketTurnCount(turns: number): TelemetryTurnBucket {
  const safe = Number.isFinite(turns) ? Math.floor(turns) : 1
  if (safe <= 1) return "1"
  if (safe <= 5) return "2-5"
  if (safe <= 20) return "6-20"
  return "21+"
}

export function isTelemetryDisabledByEnv(
  env?: Readonly<Record<string, string | undefined>>
): boolean {
  const source: Readonly<Record<string, string | undefined>> =
    env ?? (typeof process !== "undefined" && process.env ? process.env : {})
  const aaRaw = source.AA_TELEMETRY?.trim().toLowerCase()
  if (aaRaw && ENV_OPT_OUT_AA_TELEMETRY.has(aaRaw)) return true
  const dntRaw = source.DO_NOT_TRACK?.trim().toLowerCase()
  if (dntRaw && ENV_OPT_OUT_DO_NOT_TRACK.has(dntRaw)) return true
  return false
}

export function sanitizeShortVersion(raw: unknown): string {
  if (typeof raw !== "string") return "unknown"
  const cleaned = raw.trim()
  if (!cleaned || cleaned.length > 32) return "unknown"
  return SAFE_SHORT_VERSION_RE.test(cleaned) ? cleaned : "unknown"
}

export function formatUtcYearMonth(now: Date = new Date()): string {
  const year = now.getUTCFullYear()
  const month = String(now.getUTCMonth() + 1).padStart(2, "0")
  return `${year}-${month}`
}

export function generateAnonIdHex(): string {
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function defaultLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function getOrRotateClientAnonId(
  storage: Storage | null | undefined = defaultLocalStorage(),
  now: Date = new Date()
): string {
  const currentMonth = formatUtcYearMonth(now)
  if (storage) {
    try {
      const raw = storage.getItem(TELEMETRY_ANON_ID_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as { month?: unknown; id?: unknown }
        if (
          parsed &&
          parsed.month === currentMonth &&
          typeof parsed.id === "string" &&
          ANON_ID_RE.test(parsed.id)
        ) {
          return parsed.id
        }
      }
    } catch {
      // Regenerate below when storage content is corrupted or inaccessible.
    }
  }
  const freshId = generateAnonIdHex()
  if (storage) {
    try {
      storage.setItem(
        TELEMETRY_ANON_ID_STORAGE_KEY,
        JSON.stringify({ month: currentMonth, id: freshId })
      )
    } catch {
      // Ignore quota or privacy-mode storage errors.
    }
  }
  return freshId
}

// ── Web Preference Storage (Reactive) ──

const webPrefListeners = new Set<() => void>()

export function readWebTelemetryEnabled(
  storage: Storage | null | undefined = defaultLocalStorage()
): boolean {
  if (!storage) return true
  try {
    const raw = storage.getItem(TELEMETRY_ENABLED_STORAGE_KEY)
    if (raw === null) return true
    const lower = raw.trim().toLowerCase()
    if (lower === "false" || lower === "0" || lower === "off" || lower === "no") return false
    return true
  } catch {
    return true
  }
}

export function writeWebTelemetryEnabled(
  enabled: boolean,
  storage: Storage | null | undefined = defaultLocalStorage()
): void {
  if (storage) {
    try {
      storage.setItem(TELEMETRY_ENABLED_STORAGE_KEY, enabled ? "true" : "false")
    } catch {
      // Ignore storage write errors.
    }
  }
  if (!enabled) {
    defaultReporter.clearPending()
  }
  for (const listener of webPrefListeners) {
    try {
      listener()
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function subscribeWebTelemetryEnabled(listener: () => void): () => void {
  webPrefListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === TELEMETRY_ENABLED_STORAGE_KEY) {
      listener()
    }
  }
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage)
  }
  return () => {
    webPrefListeners.delete(listener)
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage)
    }
  }
}

export function resolveEffectiveTelemetryEnabled(opts: {
  isDesktop: boolean
  desktopStatus?: { telemetry_enabled?: boolean; telemetry_env_disabled?: boolean } | null
  webEnabled?: boolean
  envDisabled?: boolean
}): boolean {
  if (opts.envDisabled) return false
  if (opts.isDesktop) {
    if (opts.desktopStatus?.telemetry_env_disabled) return false
    return opts.desktopStatus?.telemetry_enabled ?? true
  }
  return opts.webEnabled ?? true
}

// ── Environment Detection ──

export function isMobileEmbedRuntime(): boolean {
  if (mobileEmbedExport) return true
  if (typeof document !== "undefined" && document.documentElement?.dataset?.mobileEmbed === "true") {
    return true
  }
  if (typeof window !== "undefined") {
    const p = window.location?.pathname ?? ""
    if (p === "/embed" || p.startsWith("/embed/")) return true
  }
  return false
}

export function resolveTelemetryChannel(opts?: {
  channel?: TelemetryChannel | null
  appVersion?: string | null
  serverUrl?: string | null
}): TelemetryChannel {
  if (opts?.channel === "release" || opts?.channel === "beta" || opts?.channel === "alpha") {
    return opts.channel
  }
  const bridge = getDesktopBridge()
  const browserHostname = typeof window !== "undefined" ? window.location?.hostname : undefined
  const serverHostname = extractHostnameFromUrl(opts?.serverUrl)
  const resolved = resolveAppChannel({
    envChannel: typeof process !== "undefined" ? process.env?.NEXT_PUBLIC_AA_CHANNEL : undefined,
    hostname: browserHostname,
    desktopChannel: bridge?.channel,
  })
  if (resolved === "alpha" || (serverHostname && resolveAppChannel({ hostname: serverHostname }) === "alpha")) {
    return "alpha"
  }
  const version = opts?.appVersion ?? COMPILED_APP_VERSION
  if (typeof version === "string" && /-beta(?:\.|$)/i.test(version)) {
    return "beta"
  }
  return "release"
}

export function detectShortOsLabel(): string {
  const bridge = getDesktopBridge()
  if (bridge?.platform) {
    if (bridge.platform === "darwin") return "macOS"
    if (bridge.platform === "win32") return "Windows"
    if (bridge.platform === "linux") return "Linux"
    return sanitizeShortVersion(bridge.platform)
  }
  if (typeof navigator === "undefined") return "unknown"
  const ua = navigator.userAgent || ""
  if (/iPhone|iPad|iPod/i.test(ua)) return "iOS"
  if (/Android/i.test(ua)) return "Android"
  if (/Macintosh|Mac OS X/i.test(ua)) return "macOS"
  if (/Windows/i.test(ua)) return "Windows"
  if (/CrOS/i.test(ua)) return "ChromeOS"
  if (/Linux/i.test(ua)) return "Linux"
  return "unknown"
}

export function detectFormFactor(): TelemetryFormFactor {
  if (isDesktopApp()) return "desktop"
  if (typeof window === "undefined") return "unknown"
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : ""
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua)) return "tablet"
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return "tablet"
  if (/Mobi|iPhone|iPod|Android.*Mobile/i.test(ua)) return "phone"
  const width = window.innerWidth
  if (Number.isFinite(width) && width > 0) {
    if (width < 640) return "phone"
    if (width < 1024) return "tablet"
  }
  return "desktop"
}

export function resolveClientAppVersion(): string {
  const compiled = sanitizeShortVersion(COMPILED_APP_VERSION)
  if (compiled !== "unknown") return compiled
  const bridge = getDesktopBridge()
  return sanitizeShortVersion(bridge?.version)
}

// ── Event Sanitization & Wire Builder ──

function canonicalDimKey(dims: Readonly<Record<string, string>>): string {
  const keys = Object.keys(dims).sort()
  return keys.map((k) => `${k}=${dims[k]}`).join("&")
}

export function sanitizeTelemetryEvent(input: {
  name: TelemetryEventName
  count?: number
  dims?: Readonly<Record<string, unknown>>
}): TelemetryEventItem | null {
  const rawCount = input.count ?? 1
  if (!Number.isInteger(rawCount) || rawCount < 1) return null
  const count = Math.min(rawCount, MAX_COUNT_PER_EVENT)

  const rawDims = input.dims ?? {}
  const safeDims: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(rawDims)) {
    if (!FORBIDDEN_FIELD_SET.has(key)) {
      safeDims[key] = val
    }
  }

  const dims: Record<string, string> = {}

  if (input.name === "client.active") {
    return { name: "client.active", count, dims }
  }

  if (input.name === "feature.used") {
    const feat = typeof safeDims.feature === "string" ? safeDims.feature.trim().toLowerCase() : ""
    if (!TELEMETRY_FEATURE_SET.has(feat)) return null
    dims.feature = feat
    return { name: "feature.used", count, dims }
  }

  if (input.name === "connection.result") {
    const conn =
      typeof safeDims.connection === "string" ? safeDims.connection.trim().toLowerCase() : ""
    const outcome =
      typeof safeDims.outcome === "string" ? safeDims.outcome.trim().toLowerCase() : ""
    if (!CONNECTION_TYPE_SET.has(conn) || !OUTCOME_SET.has(outcome)) return null
    dims.connection = conn
    dims.outcome = outcome
    if (typeof safeDims.latency_bucket === "number") {
      dims.latency_bucket = bucketLatencyMs(safeDims.latency_bucket)
    } else if (
      typeof safeDims.latency_bucket === "string" &&
      LATENCY_BUCKET_SET.has(safeDims.latency_bucket.trim())
    ) {
      dims.latency_bucket = safeDims.latency_bucket.trim()
    }
    if (outcome === "error") {
      dims.error_code = normalizeErrorCode(safeDims.error_code)
    }
    return { name: "connection.result", count, dims }
  }

  if (input.name === "client.error") {
    const rawMod = typeof safeDims.module === "string" ? safeDims.module.trim().toLowerCase() : ""
    dims.module = ERROR_MODULE_SET.has(rawMod) ? rawMod : "other"
    dims.error_code = normalizeErrorCode(safeDims.error_code)
    return { name: "client.error", count, dims }
  }

  return null
}

export function classifyErrorCode(err: unknown): TelemetryErrorCode {
  if (!err) return "unknown"
  if (typeof err === "string") return normalizeErrorCode(err)
  if (typeof err === "object") {
    const rec = err as { code?: unknown; reason?: unknown; name?: unknown }
    if (typeof rec.code === "string") {
      const direct = normalizeErrorCode(rec.code)
      if (direct !== "unknown") return direct
      const lower = rec.code.toLowerCase()
      if (lower.includes("timeout") || lower === "deadline_exceeded") return "timeout"
      if (lower.includes("offline") || lower === "device_offline" || lower === "unavailable") return "offline"
      if (lower.includes("e2e") || lower.includes("handshake") || lower === "e2e_not_paired") {
        return "e2e_handshake_failed"
      }
      if (lower.includes("auth") || lower === "unauthenticated" || lower === "tunnel_revoked") {
        return "auth_expired"
      }
      if (lower.includes("permission") || lower.includes("forbidden")) return "permission_denied"
      if (lower.includes("not_found")) return "not_found"
      if (lower.includes("cancel") || lower.includes("abort")) return "cancelled"
      if (lower.includes("rate")) return "rate_limited"
    }
    if (typeof rec.name === "string" && rec.name === "AbortError") {
      return "cancelled"
    }
  }
  const rpc = inspectRpcError(err)
  const fromReason = normalizeErrorCode(rpc.reason)
  if (fromReason !== "unknown") return fromReason
  const fromCode = normalizeErrorCode(rpc.code)
  if (fromCode !== "unknown") return fromCode
  if (rpc.code === "deadline_exceeded") return "timeout"
  if (rpc.code === "unavailable") return "offline"
  if (rpc.code === "unauthenticated") return "auth_expired"
  if (rpc.code === "permission_denied") return "permission_denied"
  if (rpc.code === "cancelled") return "cancelled"
  if (rpc.code === "resource_exhausted") return "rate_limited"
  if (rpc.code === "not_found") return "not_found"
  if (err instanceof TypeError) return "network"
  return "unknown"
}

export function buildTelemetryBatchPayload(input: {
  anonId: string
  channel: TelemetryChannel
  platform: TelemetryClientPlatform
  appVersion: string
  osVersion: string
  formFactor: TelemetryFormFactor
  events: readonly TelemetryEventItem[]
}): TelemetryBatchPayload {
  const safeAnonId = ANON_ID_RE.test(input.anonId) ? input.anonId : generateAnonIdHex()
  return {
    schema_version: TELEMETRY_CONTRACT_VERSION,
    anon_id: safeAnonId,
    channel: input.channel,
    platform: input.platform,
    app_version: sanitizeShortVersion(input.appVersion),
    os_version: sanitizeShortVersion(input.osVersion),
    webview_major: null,
    form_factor: input.formFactor,
    events: input.events.slice(0, MAX_EVENTS_PER_BATCH).map((ev) => ({
      name: ev.name,
      count: Math.max(1, Math.min(MAX_COUNT_PER_EVENT, Math.floor(ev.count))),
      dims: { ...ev.dims },
    })),
  }
}

// ── Reporter & Modern Transport (`fetchLater` + `visibilitychange`/`keepalive`) ──

export interface ClientTelemetryReporterDeps {
  fetchImpl?: typeof globalThis.fetch
  fetchLaterImpl?: FetchLaterFn | null
  storage?: Storage | null
  sessionStorage?: Storage | null
  now?: () => Date
  batchWindowMs?: number
  resolveEndpointUrl?: (serverUrl: string) => string
}

export class ClientTelemetryReporter {
  private config: ClientTelemetryConfig = {
    serverUrl: null,
    enabled: false,
  }
  private readonly queue = new Map<string, TelemetryEventItem>()
  private fetchLaterController: AbortController | null = null
  private fetchLaterResult: FetchLaterResultLike | null = null
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private visibilityBound = false
  private sessionActiveSent = false
  private readonly deps: ClientTelemetryReporterDeps

  constructor(deps: ClientTelemetryReporterDeps = {}) {
    this.deps = deps
  }

  private get nowDate(): Date {
    return this.deps.now ? this.deps.now() : new Date()
  }

  private get storage(): Storage | null {
    return this.deps.storage !== undefined ? this.deps.storage : defaultLocalStorage()
  }

  private get sessionStore(): Storage | null {
    if (this.deps.sessionStorage !== undefined) return this.deps.sessionStorage
    if (typeof window === "undefined") return null
    try {
      return window.sessionStorage
    } catch {
      return null
    }
  }

  private get batchWindowMs(): number {
    return this.deps.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS
  }

  private resolveFetchLater(): FetchLaterFn | null {
    if (this.deps.fetchLaterImpl !== undefined) return this.deps.fetchLaterImpl
    const candidate = (globalThis as { fetchLater?: unknown }).fetchLater
    return typeof candidate === "function" ? (candidate as FetchLaterFn) : null
  }

  private resolveFetch(): typeof globalThis.fetch | null {
    if (this.deps.fetchImpl) return this.deps.fetchImpl
    return typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null
  }

  private canEmit(): boolean {
    if (!this.config.enabled) return false
    const inEmbed = this.config.isMobileEmbed ?? isMobileEmbedRuntime()
    if (inEmbed) return false
    const server = this.config.serverUrl?.trim()
    return Boolean(server)
  }

  private resolveBatchEndpoint(): string | null {
    const base = this.config.serverUrl?.trim().replace(/\/+$/, "")
    if (!base) return null
    const raw = `${base}${TELEMETRY_ENDPOINT_PATH}`
    if (this.deps.resolveEndpointUrl) return this.deps.resolveEndpointUrl(base)
    return controlFetchUrl(raw)
  }

  configure(next: ClientTelemetryConfig): void {
    const prevServer = this.config.serverUrl
    this.config = { ...next }
    if (!this.canEmit()) {
      this.clearPending()
      return
    }
    const cleanServer = next.serverUrl?.trim().replace(/\/+$/, "")
    if (cleanServer && cleanServer !== prevServer && isDesktopApp()) {
      void ensureDesktopAllowedOrigin(`${cleanServer}${TELEMETRY_ENDPOINT_PATH}`)
    }
  }

  clearPending(): void {
    this.queue.clear()
    if (this.fetchLaterController) {
      try {
        this.fetchLaterController.abort()
      } catch {
        // Ignore abort errors.
      }
      this.fetchLaterController = null
    }
    this.fetchLaterResult = null
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.unbindVisibilityFlush()
  }

  get queuedCount(): number {
    return this.queue.size
  }

  private buildCurrentPayload(): TelemetryBatchPayload | null {
    if (this.queue.size === 0) return null
    const appVersion = this.config.appVersion ?? resolveClientAppVersion()
    const channel = resolveTelemetryChannel({
      channel: this.config.channel,
      appVersion,
      serverUrl: this.config.serverUrl,
    })
    const platform: TelemetryClientPlatform =
      this.config.platform ?? (isDesktopApp() ? "desktop" : "web")
    const osVersion = this.config.osVersion ?? detectShortOsLabel()
    const formFactor = this.config.formFactor ?? detectFormFactor()
    const anonId = getOrRotateClientAnonId(this.storage, this.nowDate)
    return buildTelemetryBatchPayload({
      anonId,
      channel,
      platform,
      appVersion,
      osVersion,
      formFactor,
      events: Array.from(this.queue.values()),
    })
  }

  track(input: {
    name: TelemetryEventName
    count?: number
    dims?: Readonly<Record<string, unknown>>
  }): boolean {
    if (!this.canEmit()) return false

    if (this.fetchLaterResult?.activated) {
      this.queue.clear()
      this.fetchLaterResult = null
      this.fetchLaterController = null
    }

    const clean = sanitizeTelemetryEvent(input)
    if (!clean) return false

    const key = `${clean.name}\u0000${canonicalDimKey(clean.dims)}`
    const existing = this.queue.get(key)
    if (existing) {
      existing.count = Math.min(MAX_COUNT_PER_EVENT, existing.count + clean.count)
    } else {
      if (this.queue.size >= MAX_EVENTS_PER_BATCH) {
        this.flushNow()
      }
      this.queue.set(key, clean)
    }

    this.scheduleDelivery()
    return true
  }

  trackClientActive(): boolean {
    if (!this.canEmit()) return false
    if (this.sessionActiveSent) return false

    const nowMs = this.nowDate.getTime()
    const stores = [this.sessionStore, this.storage]
    for (const store of stores) {
      if (!store) continue
      try {
        const raw = store.getItem(TELEMETRY_LAST_ACTIVE_STORAGE_KEY)
        if (raw) {
          const prevMs = Number(raw)
          if (Number.isFinite(prevMs) && nowMs - prevMs < ACTIVE_DEDUPE_WINDOW_MS) {
            this.sessionActiveSent = true
            return false
          }
        }
      } catch {
        // Ignore storage read errors.
      }
    }

    const tracked = this.track({ name: "client.active" })
    if (tracked) {
      this.sessionActiveSent = true
      for (const store of stores) {
        if (!store) continue
        try {
          store.setItem(TELEMETRY_LAST_ACTIVE_STORAGE_KEY, String(nowMs))
        } catch {
          // Ignore storage write errors.
        }
      }
    }
    return tracked
  }

  private scheduleDelivery(): void {
    const endpoint = this.resolveBatchEndpoint()
    if (!endpoint) return
    const payload = this.buildCurrentPayload()
    if (!payload) return

    const fetchLaterFn = this.resolveFetchLater()
    if (fetchLaterFn) {
      if (this.fetchLaterController) {
        try {
          this.fetchLaterController.abort()
        } catch {
          // Ignore abort failures.
        }
      }
      const controller = new AbortController()
      this.fetchLaterController = controller
      try {
        this.fetchLaterResult = fetchLaterFn(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "omit",
          body: JSON.stringify(payload),
          signal: controller.signal,
          activateAfter: this.batchWindowMs,
        })
        return
      } catch {
        // Quota error or unsupported custom scheme (e.g. Electron app://): fall back cleanly below.
        this.fetchLaterController = null
        this.fetchLaterResult = null
      }
    }

    this.bindVisibilityFlush()
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flushNow()
    }, this.batchWindowMs)
  }

  private readonly handleVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      this.flushNow()
    }
  }

  private bindVisibilityFlush(): void {
    if (this.visibilityBound || typeof document === "undefined") return
    document.addEventListener("visibilitychange", this.handleVisibilityChange)
    this.visibilityBound = true
  }

  private unbindVisibilityFlush(): void {
    if (!this.visibilityBound || typeof document === "undefined") return
    document.removeEventListener("visibilitychange", this.handleVisibilityChange)
    this.visibilityBound = false
  }

  flushNow(): boolean {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.canEmit() || this.queue.size === 0) {
      this.unbindVisibilityFlush()
      return false
    }
    if (this.fetchLaterController) {
      try {
        this.fetchLaterController.abort()
      } catch {
        // Ignore abort errors.
      }
      this.fetchLaterController = null
      this.fetchLaterResult = null
    }
    const endpoint = this.resolveBatchEndpoint()
    const fetchFn = this.resolveFetch()
    const payload = this.buildCurrentPayload()
    this.queue.clear()
    this.unbindVisibilityFlush()

    if (!endpoint || !fetchFn || !payload) return false

    const init: PriorityRequestInit = {
      method: "POST",
      keepalive: true,
      credentials: "omit",
      priority: "low",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
    try {
      void Promise.resolve(fetchFn(endpoint, init)).catch(() => undefined)
      return true
    } catch {
      return false
    }
  }
}

const defaultReporter = new ClientTelemetryReporter()

export function configureClientTelemetry(config: ClientTelemetryConfig): void {
  defaultReporter.configure(config)
}

export function trackClientActive(): boolean {
  return defaultReporter.trackClientActive()
}

export function trackFeatureUsed(feature: TelemetryFeature): boolean {
  return defaultReporter.track({ name: "feature.used", dims: { feature } })
}

export function trackConnectionResult(input: {
  connection: TelemetryConnectionType
  outcome: TelemetryOutcome
  latencyMs?: number
  errorCode?: unknown
}): boolean {
  const dims: Record<string, unknown> = {
    connection: input.connection,
    outcome: input.outcome,
  }
  if (typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs)) {
    dims.latency_bucket = bucketLatencyMs(input.latencyMs)
  }
  if (input.outcome === "error") {
    dims.error_code = normalizeErrorCode(input.errorCode)
  }
  return defaultReporter.track({ name: "connection.result", dims })
}

export function trackClientError(
  module: TelemetryErrorModule,
  errorCode?: unknown
): boolean {
  return defaultReporter.track({
    name: "client.error",
    dims: {
      module,
      error_code: normalizeErrorCode(errorCode),
    },
  })
}

export function flushClientTelemetry(): boolean {
  return defaultReporter.flushNow()
}

export function clearClientTelemetryQueue(): void {
  defaultReporter.clearPending()
}

export function createClientTelemetryReporter(
  deps?: ClientTelemetryReporterDeps
): ClientTelemetryReporter {
  return new ClientTelemetryReporter(deps)
}

/**
 * Convenience helper for checking whether an error came from a specific client module
 * without inspecting free-text messages.
 */
export function inferClientErrorModule(err: unknown): TelemetryErrorModule {
  if (err && typeof err === "object") {
    const name = String((err as { name?: unknown }).name ?? "").toLowerCase()
    if (name.includes("pairing") || name.includes("mesh") || name.includes("rpc")) return "mesh"
    if (name.includes("quota") || name.includes("indexeddb") || name.includes("storage")) return "storage"
  }
  return "ui"
}
