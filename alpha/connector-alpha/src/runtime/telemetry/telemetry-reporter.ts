/**
 * Product Improvement Program (anonymous telemetry & diagnostics) reporter for Connector v3.
 *
 * Implements the cross-stack SSOT contract (`contracts/aa-v3/telemetry.json`) 1:1:
 * - Strict allowlists for event names, built-in agent IDs, error codes, features, and dimensions.
 * - Privacy by construction: NEVER sends `Authorization` headers, `user_id`, `device_id`,
 *   `device_name`, `hostname`, paths, prompts, titles, or custom agent names.
 * - Honors per-device `telemetryEnabled` preference AND `AA_TELEMETRY` / `DO_NOT_TRACK` env opt-out.
 * - Sends ONLY to the currently configured `server_url` (never dials out when unconfigured/offline).
 * - In-memory aggregation capped at 50 entries/batch and 10,000 count/event, unref'd timers so the
 *   Node event loop is never held open, and completely silent error swallowing on 404/422/5xx/network errors.
 */
import os from "node:os";

import type { CallerIdentity } from "../../common/caller.js";
import { resolveChannel, type AppChannel } from "../../common/channel.js";
import { CONNECTOR_VERSION } from "../../common/version.js";

export const TELEMETRY_SCHEMA_VERSION = 1 as const;
export const TELEMETRY_ENDPOINT_PATH = "/telemetry/batch";
export const TELEMETRY_MAX_EVENTS_PER_BATCH = 50;
export const TELEMETRY_MAX_COUNT_PER_EVENT = 10_000;
export const TELEMETRY_DEFAULT_FLUSH_INTERVAL_MS = 5 * 60 * 1000;
export const TELEMETRY_INITIAL_HEARTBEAT_DELAY_MS = 15_000;
export const TELEMETRY_INSTALLED_AGENTS_TTL_MS = 6 * 60 * 60 * 1000;
export const TELEMETRY_DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
export const TELEMETRY_SHUTDOWN_FLUSH_TIMEOUT_MS = 2_000;

export const TELEMETRY_ANON_ID_REGEX = /^[0-9a-f]{32}$/;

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
] as const;

export type BuiltinTelemetryAgentId = (typeof BUILTIN_AGENT_IDS)[number];
export type TelemetryAgentId = BuiltinTelemetryAgentId | "custom";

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
] as const;

export type TelemetryErrorCode = (typeof TELEMETRY_ERROR_CODES)[number];

export const TELEMETRY_LATENCY_BUCKETS = ["<300ms", "300ms-1s", "1-3s", ">3s"] as const;
export type TelemetryLatencyBucket = (typeof TELEMETRY_LATENCY_BUCKETS)[number];

export const TELEMETRY_TURN_BUCKETS = ["1", "2-5", "6-20", "21+"] as const;
export type TelemetryTurnBucket = (typeof TELEMETRY_TURN_BUCKETS)[number];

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
] as const;

export type TelemetryFeature = (typeof TELEMETRY_FEATURES)[number];

export const TELEMETRY_FORBIDDEN_FIELDS = [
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
] as const;

export type TelemetryPlatform = "macos" | "linux" | "windows";
export type TelemetryFormFactor = "desktop" | "server";
export type TelemetryConnectorMode = "standard" | "encrypted" | "local_only";
export type TelemetryTransport = "native" | "acp" | "unknown";
export type TelemetryConnection = "cloud" | "lan" | "lan_relay" | "local";
export type TelemetryOutcome = "ok" | "error";
export type TelemetryAgentLifecycleOp = "install" | "update" | "launch" | "turn";

export type TelemetryEventName =
  | "connector.active"
  | "agent.installed"
  | "agent.session_created"
  | "agent.turn_sent"
  | "feature.used"
  | "connection.result"
  | "agent.lifecycle";

export interface TelemetryEventEntry {
  name: TelemetryEventName;
  count: number;
  dims: Record<string, string>;
}

export interface TelemetryBatchPayload {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION;
  anon_id: string;
  channel: AppChannel;
  platform: TelemetryPlatform;
  app_version: string;
  os_version: string;
  webview_major: null;
  form_factor: TelemetryFormFactor;
  events: TelemetryEventEntry[];
}

export interface TelemetrySink {
  recordConnectorHeartbeat(input: {
    mode: TelemetryConnectorMode | "normal" | null | undefined;
    lanEnabled: boolean;
  }): void;
  recordInstalledAgents(agentIds: readonly string[]): void;
  recordSessionCreated(input: {
    agentId: string;
    transport?: TelemetryTransport | string | null;
    connection?: TelemetryConnection | string | null;
  }): void;
  recordTurnSent(input: {
    agentId: string;
    connection?: TelemetryConnection | string | null;
    turnCount: number;
  }): void;
  recordAgentLifecycle(input: {
    agentId: string;
    op: TelemetryAgentLifecycleOp;
    outcome: TelemetryOutcome;
    errorCode?: string | null;
  }): void;
  recordConnectionResult(input: {
    connection: TelemetryConnection;
    outcome: TelemetryOutcome;
    latencyMs?: number;
    errorCode?: string | null;
  }): void;
  recordFeatureUsed(feature: TelemetryFeature): void;
}

export interface TelemetryReporterOptions {
  /** Persisted per-device telemetry toggle (defaults to true in StateDb). */
  isEnabled: () => boolean;
  /** Lazily retrieves or rotates the monthly UTC 32-hex anonymous ID. */
  getAnonId: (now?: Date) => string;
  /** Returns currently configured server URL (e.g. active profile's serverUrl), or null/undefined if offline/unconfigured. */
  getServerUrl: () => string | null | undefined;
  /** Optional heartbeat supplier invoked on initial heartbeat and periodic flush. */
  getHeartbeatContext?: () => { mode: TelemetryConnectorMode | "normal" | null | undefined; lanEnabled: boolean } | null;
  /** Optional installed agent IDs supplier invoked on initial heartbeat and periodic flush (deduped every 6h). */
  getInstalledAgentIds?: () => readonly string[] | null;
  channel?: AppChannel;
  appVersion?: string;
  platform?: NodeJS.Platform;
  osRelease?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Periodic flush cadence in ms (default 5 min; 0 disables periodic timer). */
  flushIntervalMs?: number;
  /** Initial heartbeat delay in ms after start() (default 15s; 0 disables initial heartbeat timer). */
  initialHeartbeatDelayMs?: number;
  /** Installed-agents snapshot dedup window in ms (default 6h). */
  installedAgentsTtlMs?: number;
  /** HTTP request timeout in ms (default 8s). */
  requestTimeoutMs?: number;
  /** Optional debug callback invoked when a batch is dropped (never loud warnings/errors). */
  onDrop?: (reason: string) => void;
}

const BUILTIN_AGENT_ID_SET: ReadonlySet<string> = new Set(BUILTIN_AGENT_IDS);
const TELEMETRY_ERROR_CODE_SET: ReadonlySet<string> = new Set(TELEMETRY_ERROR_CODES);
const TELEMETRY_FEATURE_SET: ReadonlySet<string> = new Set(TELEMETRY_FEATURES);
const AA_TELEMETRY_OPT_OUT_VALUES: ReadonlySet<string> = new Set(["0", "false", "off", "no"]);
const DO_NOT_TRACK_OPT_OUT_VALUES: ReadonlySet<string> = new Set(["1", "true"]);
const VALID_TRANSPORTS: ReadonlySet<string> = new Set(["native", "acp", "unknown"]);
const VALID_CONNECTIONS: ReadonlySet<string> = new Set(["cloud", "lan", "lan_relay", "local"]);
const VALID_LIFECYCLE_OPS: ReadonlySet<string> = new Set(["install", "update", "launch", "turn"]);

/**
 * Returns `true` when telemetry is unconditionally disabled by standard environment variables:
 * - `AA_TELEMETRY` in `0 | false | off | no` (case-insensitive)
 * - `DO_NOT_TRACK` in `1 | true` (case-insensitive)
 */
export function isTelemetryDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const aaRaw = env.AA_TELEMETRY?.trim().toLowerCase();
  if (aaRaw && AA_TELEMETRY_OPT_OUT_VALUES.has(aaRaw)) {
    return true;
  }
  const dntRaw = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dntRaw && DO_NOT_TRACK_OPT_OUT_VALUES.has(dntRaw)) {
    return true;
  }
  return false;
}

/**
 * Normalizes an agent ID strictly against the built-in telemetry allowlist;
 * all unknown or custom agent IDs collapse to `"custom"` so private names never leak.
 */
export function normalizeAgentId(id: string | null | undefined): TelemetryAgentId {
  if (typeof id !== "string") return "custom";
  const normalized = id.trim().toLowerCase();
  if (!normalized) return "custom";
  return BUILTIN_AGENT_ID_SET.has(normalized) ? (normalized as BuiltinTelemetryAgentId) : "custom";
}

/**
 * Normalizes an error code strictly against the telemetry allowlist;
 * all arbitrary strings, stack traces, or paths collapse to `"unknown"`.
 */
export function normalizeErrorCode(raw: string | null | undefined): TelemetryErrorCode {
  if (typeof raw !== "string") return "unknown";
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return "unknown";
  return TELEMETRY_ERROR_CODE_SET.has(normalized) ? (normalized as TelemetryErrorCode) : "unknown";
}

/** Buckets latency milliseconds into the SSOT coarse ranges. */
export function bucketLatencyMs(ms: number): TelemetryLatencyBucket {
  if (!Number.isFinite(ms) || ms < 300) return "<300ms";
  if (ms < 1000) return "300ms-1s";
  if (ms < 3000) return "1-3s";
  return ">3s";
}

/** Buckets session turn counts into the SSOT coarse ranges. */
export function bucketTurnCount(turns: number): TelemetryTurnBucket {
  if (!Number.isFinite(turns) || turns <= 1) return "1";
  if (turns <= 5) return "2-5";
  if (turns <= 20) return "6-20";
  return "21+";
}

/** Maps Node `process.platform` to the SSOT telemetry platform identifier. */
export function resolveTelemetryPlatform(nodePlatform: NodeJS.Platform = process.platform): TelemetryPlatform {
  if (nodePlatform === "darwin") return "macos";
  if (nodePlatform === "win32") return "windows";
  return "linux";
}

/**
 * Returns a coarse OS major version string (e.g. `"macOS 15"`, `"Windows 11"`, `"Linux"`)
 * without minor/patch/kernel build details that could fingerprint a device.
 */
export function resolveTelemetryOsVersion(
  nodePlatform: NodeJS.Platform = process.platform,
  release: string = os.release(),
): string {
  if (nodePlatform === "darwin") {
    const darwinMajor = Number.parseInt(release.split(".")[0] ?? "", 10);
    if (Number.isFinite(darwinMajor) && darwinMajor >= 20) {
      // Darwin 20..24 -> macOS 11..15; Darwin 25+ -> macOS 26+ (Apple year-based numbering).
      const macMajor = darwinMajor >= 25 ? darwinMajor + 1 : darwinMajor - 9;
      return `macOS ${macMajor}`;
    }
    return "macOS";
  }
  if (nodePlatform === "win32") {
    const parts = release.split(".");
    const major = Number.parseInt(parts[0] ?? "", 10);
    const build = Number.parseInt(parts[2] ?? "", 10);
    if (major === 10 && Number.isFinite(build)) {
      return build >= 22000 ? "Windows 11" : "Windows 10";
    }
    return "Windows";
  }
  return "Linux";
}

/** Resolves coarse form factor: `"server"` on headless Linux without DISPLAY/WAYLAND_DISPLAY, else `"desktop"`. */
export function resolveTelemetryFormFactor(
  nodePlatform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): TelemetryFormFactor {
  if (nodePlatform === "linux") {
    const hasDisplay = Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
    return hasDisplay ? "desktop" : "server";
  }
  return "desktop";
}

/** Resolves a `CallerIdentity` into a coarse telemetry connection category. */
export function resolveCallerTelemetryConnection(caller?: CallerIdentity | null): TelemetryConnection {
  if (!caller) return "local";
  if (caller.surface === "remote") return "cloud";
  if (caller.surface === "lan") {
    return (caller.lanHop ?? 0) >= 1 ? "lan_relay" : "lan";
  }
  return "local";
}

/**
 * Safely classifies an arbitrary caught runtime error into one of the SSOT error codes.
 * Never passes raw error messages or file paths through to telemetry.
 */
export function classifyRuntimeErrorCode(err: unknown): TelemetryErrorCode {
  if (!err) return "unknown";
  if (typeof err === "string") {
    return normalizeErrorCode(err);
  }
  if (typeof err === "object") {
    const obj = err as {
      code?: unknown;
      name?: unknown;
      status?: unknown;
      message?: unknown;
      details?: { reason?: unknown } | null;
    };
    const reason = typeof obj.details?.reason === "string" ? obj.details.reason.trim().toLowerCase() : "";
    if (reason) {
      const direct = normalizeErrorCode(reason);
      if (direct !== "unknown") return direct;
      if (reason.includes("e2e") && reason.includes("handshake")) return "e2e_handshake_failed";
      if (reason.includes("steer") && reason.includes("turn")) return "steer_no_active_turn";
      if (reason.includes("not_installed") || reason.includes("not_found")) return "not_found";
      if (reason.includes("expired") || reason.includes("unauthenticated") || reason.includes("revoked")) {
        return "auth_expired";
      }
      if (reason.includes("forbidden") || reason.includes("denied")) return "permission_denied";
    }
    const code = typeof obj.code === "string" ? obj.code.trim().toLowerCase() : "";
    if (code) {
      const direct = normalizeErrorCode(code);
      if (direct !== "unknown") return direct;
      if (code === "deadline_exceeded" || code === "etimedout" || code === "timeout") return "timeout";
      if (code === "unauthenticated") return "auth_expired";
      if (code === "permission_denied") return "permission_denied";
      if (code === "not_found" || code === "enoent") return "not_found";
      if (code === "resource_exhausted") return "rate_limited";
      if (code === "cancelled" || code === "canceled" || code === "abort_err") return "cancelled";
      if (code === "unavailable" || code === "econnrefused" || code === "enotfound" || code === "econnreset") {
        return "network";
      }
    }
    const status = typeof obj.status === "number" ? obj.status : null;
    if (status === 401) return "auth_expired";
    if (status === 403) return "permission_denied";
    if (status === 404) return "not_found";
    if (status === 429) return "rate_limited";
    if (status === 408 || status === 504) return "timeout";

    if (obj.name === "AbortError") return "cancelled";
    const msg = typeof obj.message === "string" ? obj.message.toLowerCase() : "";
    if (msg.includes("e2e handshake")) return "e2e_handshake_failed";
    if (msg.includes("timed out") || msg.includes("timeout")) return "timeout";
    if (msg.includes("cancelled") || msg.includes("canceled") || msg.includes("aborted")) return "cancelled";
    if (msg.includes("rate limit")) return "rate_limited";
    if (msg.includes("offline")) return "offline";
    if (msg.includes("econnrefused") || msg.includes("enotfound") || msg.includes("network") || msg.includes("fetch failed")) {
      return "network";
    }
  }
  return "unknown";
}

/**
 * Classifies an agent install/update failure from error text / command output into a safe allowlisted code.
 */
export function classifyAgentInstallErrorCode(
  errorMsg: string | null | undefined,
  output?: string | null,
): TelemetryErrorCode {
  const combined = `${errorMsg ?? ""}\n${output ?? ""}`.toLowerCase();
  if (!combined.trim()) return "unknown";
  if (combined.includes("cancelled") || combined.includes("canceled")) return "cancelled";
  if (combined.includes("did not finish in") || combined.includes("timed out") || combined.includes("timeout")) {
    return "timeout";
  }
  if (combined.includes("brew") && (combined.includes("conflict") || combined.includes("already installed") || combined.includes("cannot install"))) {
    return "brew_conflict";
  }
  if (combined.includes("npm err!") || combined.includes("npm install") || combined.includes("registry.npmjs")) {
    return "npm_failed";
  }
  if (combined.includes("eacces") || combined.includes("eperm") || combined.includes("permission denied")) {
    return "permission_denied";
  }
  if (combined.includes("rate limit") || combined.includes("429")) return "rate_limited";
  if (combined.includes("enoent") || combined.includes("command not found") || combined.includes("not found")) {
    return "not_found";
  }
  if (combined.includes("econnrefused") || combined.includes("enotfound") || combined.includes("econnreset") || combined.includes("network")) {
    return "network";
  }
  return "unknown";
}

function normalizeConnectorMode(mode: TelemetryConnectorMode | "normal" | null | undefined): TelemetryConnectorMode {
  if (mode === "encrypted") return "encrypted";
  if (mode === "standard" || mode === "normal") return "standard";
  return "local_only";
}

function normalizeTransport(raw: string | null | undefined): TelemetryTransport {
  if (typeof raw === "string" && VALID_TRANSPORTS.has(raw)) {
    return raw as TelemetryTransport;
  }
  return "unknown";
}

function normalizeConnection(raw: string | null | undefined): TelemetryConnection {
  if (typeof raw === "string" && VALID_CONNECTIONS.has(raw)) {
    return raw as TelemetryConnection;
  }
  return "local";
}

function canonicalizeDims(dims: Record<string, string>): { key: string; sorted: Record<string, string> } {
  const sortedKeys = Object.keys(dims).sort();
  const sorted: Record<string, string> = {};
  for (const k of sortedKeys) {
    sorted[k] = dims[k]!;
  }
  return { key: JSON.stringify(sorted), sorted };
}

function normalizeEndpointUrl(serverUrl: string | null | undefined): string | null {
  if (typeof serverUrl !== "string") return null;
  const trimmed = serverUrl.trim().replace(/\/+$/u, "");
  if (!trimmed || !/^https?:\/\//iu.test(trimmed)) return null;
  return `${trimmed}${TELEMETRY_ENDPOINT_PATH}`;
}

export class TelemetryReporter implements TelemetrySink {
  private readonly isEnabledFn: () => boolean;
  private readonly getAnonIdFn: (now?: Date) => string;
  private readonly getServerUrlFn: () => string | null | undefined;
  private readonly getHeartbeatContextFn?: TelemetryReporterOptions["getHeartbeatContext"];
  private readonly getInstalledAgentIdsFn?: TelemetryReporterOptions["getInstalledAgentIds"];
  private readonly channelOverride?: AppChannel;
  private readonly appVersion: string;
  private readonly nodePlatform: NodeJS.Platform;
  private readonly osRelease: string;
  private readonly envOverride?: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly flushIntervalMs: number;
  private readonly initialHeartbeatDelayMs: number;
  private readonly installedAgentsTtlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onDrop?: (reason: string) => void;

  private readonly buffer = new Map<string, TelemetryEventEntry>();
  private lastInstalledAgentsAt = Number.NEGATIVE_INFINITY;
  private started = false;
  private stopped = false;
  private initialHeartbeatTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private inFlightFlush: Promise<void> | null = null;

  constructor(options: TelemetryReporterOptions) {
    this.isEnabledFn = options.isEnabled;
    this.getAnonIdFn = options.getAnonId;
    this.getServerUrlFn = options.getServerUrl;
    this.getHeartbeatContextFn = options.getHeartbeatContext;
    this.getInstalledAgentIdsFn = options.getInstalledAgentIds;
    this.channelOverride = options.channel;
    this.appVersion = options.appVersion ?? CONNECTOR_VERSION;
    this.nodePlatform = options.platform ?? process.platform;
    this.osRelease = options.osRelease ?? os.release();
    this.envOverride = options.env;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.flushIntervalMs = Math.max(0, options.flushIntervalMs ?? TELEMETRY_DEFAULT_FLUSH_INTERVAL_MS);
    this.initialHeartbeatDelayMs = Math.max(0, options.initialHeartbeatDelayMs ?? TELEMETRY_INITIAL_HEARTBEAT_DELAY_MS);
    this.installedAgentsTtlMs = Math.max(0, options.installedAgentsTtlMs ?? TELEMETRY_INSTALLED_AGENTS_TTL_MS);
    this.requestTimeoutMs = Math.max(100, options.requestTimeoutMs ?? TELEMETRY_DEFAULT_REQUEST_TIMEOUT_MS);
    this.onDrop = options.onDrop;
  }

  private currentEnv(): NodeJS.ProcessEnv {
    return this.envOverride ?? process.env;
  }

  private resolveActiveChannel(): AppChannel {
    return resolveChannel(
      this.channelOverride ? { channel: this.channelOverride } : { env: this.currentEnv() },
    );
  }

  /** Whether telemetry is currently permitted by both env opt-out and per-device setting. */
  isEffectivelyEnabled(): boolean {
    if (isTelemetryDisabledByEnv(this.currentEnv())) return false;
    try {
      return Boolean(this.isEnabledFn());
    } catch {
      return false;
    }
  }

  /** Current number of distinct aggregated event buckets queued in memory. */
  get bufferedCount(): number {
    return this.buffer.size;
  }

  /** Clears all queued in-memory telemetry buckets (e.g. immediately when user opts out). */
  clearBuffer(): void {
    this.buffer.clear();
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;

    if (this.initialHeartbeatDelayMs > 0) {
      this.initialHeartbeatTimer = setTimeout(() => {
        this.initialHeartbeatTimer = null;
        if (this.stopped) return;
        this.captureHeartbeatAndInstalledSnapshot();
        void this.flushNow();
      }, this.initialHeartbeatDelayMs);
      this.initialHeartbeatTimer.unref?.();
    }

    if (this.flushIntervalMs > 0) {
      this.flushTimer = setInterval(() => {
        if (this.stopped) return;
        this.captureHeartbeatAndInstalledSnapshot();
        void this.flushNow();
      }, this.flushIntervalMs);
      this.flushTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.initialHeartbeatTimer) {
      clearTimeout(this.initialHeartbeatTimer);
      this.initialHeartbeatTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushNow({ timeoutMs: Math.min(this.requestTimeoutMs, TELEMETRY_SHUTDOWN_FLUSH_TIMEOUT_MS) });
  }

  private captureHeartbeatAndInstalledSnapshot(): void {
    if (!this.isEffectivelyEnabled()) {
      this.buffer.clear();
      return;
    }
    try {
      const hb = this.getHeartbeatContextFn?.();
      if (hb) {
        this.recordConnectorHeartbeat(hb);
      }
    } catch {
      // ignore supplier errors
    }
    try {
      const installed = this.getInstalledAgentIdsFn?.();
      if (installed && installed.length > 0) {
        this.recordInstalledAgents(installed);
      }
    } catch {
      // ignore supplier errors
    }
  }

  private enqueue(name: TelemetryEventName, dims: Record<string, string>, count = 1): void {
    if (!this.isEffectivelyEnabled()) {
      this.buffer.clear();
      return;
    }
    const safeDelta = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
    const { key: dimsKey, sorted } = canonicalizeDims(dims);
    const mapKey = `${name}\0${dimsKey}`;
    const existing = this.buffer.get(mapKey);
    if (existing) {
      existing.count = Math.min(TELEMETRY_MAX_COUNT_PER_EVENT, existing.count + safeDelta);
      return;
    }
    if (this.buffer.size >= TELEMETRY_MAX_EVENTS_PER_BATCH) {
      this.onDrop?.("batch_cap_reached");
      return;
    }
    this.buffer.set(mapKey, {
      name,
      count: Math.min(TELEMETRY_MAX_COUNT_PER_EVENT, safeDelta),
      dims: sorted,
    });
  }

  recordConnectorHeartbeat(input: {
    mode: TelemetryConnectorMode | "normal" | null | undefined;
    lanEnabled: boolean;
  }): void {
    this.enqueue("connector.active", {
      mode: normalizeConnectorMode(input.mode),
      lan_enabled: input.lanEnabled ? "true" : "false",
    });
  }

  recordInstalledAgents(agentIds: readonly string[]): void {
    if (!this.isEffectivelyEnabled()) {
      this.buffer.clear();
      return;
    }
    const nowMs = this.now();
    if (nowMs - this.lastInstalledAgentsAt < this.installedAgentsTtlMs) {
      return;
    }
    const deduped = new Set<TelemetryAgentId>();
    for (const rawId of agentIds) {
      deduped.add(normalizeAgentId(rawId));
    }
    if (deduped.size === 0) return;
    this.lastInstalledAgentsAt = nowMs;
    for (const agentId of deduped) {
      this.enqueue("agent.installed", { agent_id: agentId }, 1);
    }
  }

  recordSessionCreated(input: {
    agentId: string;
    transport?: TelemetryTransport | string | null;
    connection?: TelemetryConnection | string | null;
  }): void {
    this.enqueue("agent.session_created", {
      agent_id: normalizeAgentId(input.agentId),
      transport: normalizeTransport(input.transport),
      connection: normalizeConnection(input.connection),
    });
  }

  recordTurnSent(input: {
    agentId: string;
    connection?: TelemetryConnection | string | null;
    turnCount: number;
  }): void {
    this.enqueue("agent.turn_sent", {
      agent_id: normalizeAgentId(input.agentId),
      connection: normalizeConnection(input.connection),
      turn_bucket: bucketTurnCount(input.turnCount),
    });
  }

  recordAgentLifecycle(input: {
    agentId: string;
    op: TelemetryAgentLifecycleOp;
    outcome: TelemetryOutcome;
    errorCode?: string | null;
  }): void {
    if (!VALID_LIFECYCLE_OPS.has(input.op)) return;
    const outcome: TelemetryOutcome = input.outcome === "error" ? "error" : "ok";
    const dims: Record<string, string> = {
      agent_id: normalizeAgentId(input.agentId),
      op: input.op,
      outcome,
    };
    if (outcome === "error") {
      dims.error_code = normalizeErrorCode(input.errorCode);
    } else if (input.errorCode) {
      dims.error_code = normalizeErrorCode(input.errorCode);
    }
    this.enqueue("agent.lifecycle", dims);
  }

  recordConnectionResult(input: {
    connection: TelemetryConnection;
    outcome: TelemetryOutcome;
    latencyMs?: number;
    errorCode?: string | null;
  }): void {
    const outcome: TelemetryOutcome = input.outcome === "error" ? "error" : "ok";
    const dims: Record<string, string> = {
      connection: normalizeConnection(input.connection),
      outcome,
    };
    if (input.latencyMs !== undefined) {
      dims.latency_bucket = bucketLatencyMs(input.latencyMs);
    }
    if (outcome === "error") {
      dims.error_code = normalizeErrorCode(input.errorCode);
    } else if (input.errorCode) {
      dims.error_code = normalizeErrorCode(input.errorCode);
    }
    this.enqueue("connection.result", dims);
  }

  recordFeatureUsed(feature: TelemetryFeature): void {
    if (!TELEMETRY_FEATURE_SET.has(feature)) return;
    this.enqueue("feature.used", { feature });
  }

  /**
   * Flushes all currently aggregated telemetry events in a single anonymous POST to
   * `${serverUrl}/telemetry/batch` with ZERO Authorization header.
   * Never throws; silently drops batches on opt-out, missing serverUrl, 404/422/5xx, or network errors.
   */
  async flushNow(options?: { timeoutMs?: number }): Promise<void> {
    if (this.inFlightFlush) {
      await this.inFlightFlush.catch(() => undefined);
    }
    if (!this.isEffectivelyEnabled()) {
      this.buffer.clear();
      return;
    }
    if (this.buffer.size === 0) return;

    let endpoint: string | null = null;
    try {
      endpoint = normalizeEndpointUrl(this.getServerUrlFn());
    } catch {
      endpoint = null;
    }
    if (!endpoint) {
      this.buffer.clear();
      return;
    }

    const events = [...this.buffer.values()].slice(0, TELEMETRY_MAX_EVENTS_PER_BATCH);
    this.buffer.clear();
    if (events.length === 0) return;

    let anonId: string;
    try {
      anonId = this.getAnonIdFn(new Date(this.now()));
    } catch {
      this.onDrop?.("anon_id_unavailable");
      return;
    }
    if (typeof anonId !== "string" || !TELEMETRY_ANON_ID_REGEX.test(anonId)) {
      this.onDrop?.("invalid_anon_id");
      return;
    }

    const payload: TelemetryBatchPayload = {
      schema_version: TELEMETRY_SCHEMA_VERSION,
      anon_id: anonId,
      channel: this.resolveActiveChannel(),
      platform: resolveTelemetryPlatform(this.nodePlatform),
      app_version: this.appVersion,
      os_version: resolveTelemetryOsVersion(this.nodePlatform, this.osRelease),
      webview_major: null,
      form_factor: resolveTelemetryFormFactor(this.nodePlatform, this.currentEnv()),
      events: events.map((entry) => ({
        name: entry.name,
        count: Math.min(TELEMETRY_MAX_COUNT_PER_EVENT, Math.max(1, Math.floor(entry.count))),
        dims: entry.dims,
      })),
    };

    const timeoutMs = Math.max(100, options?.timeoutMs ?? this.requestTimeoutMs);
    const run = (async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: ac.signal,
        });
        if (!res.ok) {
          this.onDrop?.(`http_${res.status}`);
        }
        // Drain/cancel body to avoid leaking underlying sockets on keep-alive pools.
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
      } catch {
        this.onDrop?.("network_error");
      } finally {
        clearTimeout(timer);
      }
    })();

    this.inFlightFlush = run;
    try {
      await run;
    } finally {
      if (this.inFlightFlush === run) {
        this.inFlightFlush = null;
      }
    }
  }
}
