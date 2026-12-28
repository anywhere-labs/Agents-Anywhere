/**
 * OpenCode HTTP client: Basic auth (@opencode:<password>), query handling, timeouts,
 * bounded retries for idempotent requests, and OpenCode HTTP error -> AAP error mapping.
 */

import { AapError, type Command } from "@anywhere-labs/aap";

import { mapCommands } from "./mappers.js";
import {
  asArr,
  asStr,
  isRecord,
  parseOcInfo,
  type FetchLike,
  type OcAgentInfo,
  type OcCommandInfo,
  type OcDataResponse,
  type OcInfo,
  type OcModelInfo,
} from "./types.js";

export type { FetchLike };

const AUTH_USERNAME = "opencode";
const DEFAULT_TIMEOUT_MS = 10_000;
const INFO_TIMEOUT_MS = 2_500;
const RETRY_DELAYS_MS = [250, 750] as const;

export class OpenCodeHttpError extends Error {
  readonly status: number;
  readonly tag: string;
  readonly bodyText: string;
  readonly retryable: boolean;

  constructor(status: number, tag: string, message: string, bodyText: string, retryable?: boolean) {
    super(message);
    this.name = "OpenCodeHttpError";
    this.status = status;
    this.tag = tag;
    this.bodyText = bodyText;
    this.retryable = retryable ?? (status === 429 || status >= 500);
  }
}

const NOT_FOUND_BASE_TAGS = new Set([
  "SessionNotFound",
  "LocationNotFound",
  "CommandNotFound",
  "PermissionNotFound",
  "FormNotFound",
  "ModelNotFound",
  "AgentNotFound",
  "SkillLoad",
]);

function baseTagOf(tag: string): string {
  return tag.endsWith("Error") ? tag.slice(0, -"Error".length) : tag;
}

function isAbortLike(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  const cause = (err as { cause?: unknown }).cause;
  return cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError");
}

function isTimeoutLike(err: unknown): boolean {
  if (err instanceof Error && err.name === "TimeoutError") return true;
  if (!(err instanceof Error)) return false;
  const cause = (err as { cause?: unknown }).cause;
  return cause instanceof Error && cause.name === "TimeoutError";
}

function safeMessage(err: unknown): string {
  if (err instanceof Error) return err.message.slice(0, 500);
  return String(err).slice(0, 500);
}

function httpErrorToAapError(err: OpenCodeHttpError, context?: "interact"): AapError {
  const status = err.status;
  const baseTag = baseTagOf(err.tag);
  const tag = err.tag || "HttpError";
  const message = `OpenCode ${status} ${tag}: ${err.message}`.slice(0, 500);
  const details = { status, tag };
  if (status === 401 || status === 403 || baseTag === "Unauthorized") {
    return new AapError("unauthenticated", message, { retryable: false, details });
  }
  if (
    context === "interact" &&
    status === 404 &&
    (baseTag === "FormNotFound" || baseTag === "PermissionNotFound")
  ) {
    return new AapError("interaction_closed", message, { retryable: false, details });
  }
  if (baseTag === "FormAlreadySettled") {
    return new AapError("interaction_closed", message, { retryable: false, details });
  }
  if (status === 409) {
    return new AapError("busy", message, { retryable: true, details });
  }
  if (status === 404 || NOT_FOUND_BASE_TAGS.has(baseTag)) {
    return new AapError("not_found", message, { retryable: false, details });
  }
  if (
    status === 400 ||
    status === 422 ||
    baseTag === "InvalidRequest" ||
    baseTag === "InvalidCursor" ||
    baseTag === "FormInvalidAnswer" ||
    baseTag === "UnsupportedModel"
  ) {
    return new AapError("invalid_argument", message, { retryable: false, details });
  }
  if (status === 413) {
    return new AapError("payload_too_large", message, { retryable: false, details });
  }
  if (status === 429 || status >= 500) {
    return new AapError("internal", message, { retryable: true, details });
  }
  return new AapError("internal", message, { retryable: false, details });
}

/** Maps any transport/HTTP failure to the AAP error table (design §5.1). */
export function toAapError(err: unknown, context?: "interact"): AapError {
  if (err instanceof AapError) return err;
  if (err instanceof OpenCodeHttpError) return httpErrorToAapError(err, context);
  if (isAbortLike(err)) {
    if (isTimeoutLike(err)) {
      return new AapError("internal", "OpenCode 请求超时", { retryable: true, cause: err });
    }
    return new AapError("cancelled", "OpenCode 请求已取消", { cause: err });
  }
  if (err instanceof SyntaxError) {
    return new AapError("internal", "OpenCode 响应解析失败", { retryable: true, cause: err });
  }
  const code = isRecord(err) ? asStr(err.code) : "";
  if (
    err instanceof TypeError ||
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(
      code,
    )
  ) {
    return new AapError("internal", `OpenCode 网络错误: ${safeMessage(err)}`, { retryable: true, cause: err });
  }
  return new AapError("internal", safeMessage(err) || "OpenCode 请求失败", { retryable: false, cause: err });
}

/**
 * Redacts credentials from log lines: Basic/Authorization headers, URL userinfo,
 * `opencode:<base64>` tokens, env password assignments, and any explicit secret values.
 */
export function redactSecrets(line: string, secrets: readonly string[] = []): string {
  let out = line;
  for (const secret of secrets) {
    if (secret && secret.length >= 3) out = out.split(secret).join("[redacted]");
  }
  out = out.replace(/\b(Basic)\s+[A-Za-z0-9+/=_-]+/gu, "$1 [redacted]");
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9+/=._~-]+/gu, "$1 [redacted]");
  out = out.replace(/(Authorization\s*[:=]\s*)(?:(?:Basic|Bearer)\s+)?[^\s,;]+/giu, "$1[redacted]");
  out = out.replace(/\bopencode:[A-Za-z0-9+/=_-]+/gu, "opencode:[redacted]");
  out = out.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+)(?::[^/\s@]*)?@/giu,
    "$1[redacted]@",
  );
  out = out.replace(/(OPENCODE(?:_SERVER)?_PASSWORD\s*[=:]\s*)\S+/gu, "$1[redacted]");
  return out;
}

export interface OpenCodeClientOptions {
  baseUrl: string;
  password: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  defaultTimeoutMs?: number;
  jitter?: () => number;
}

export interface OcRequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Retry this request on retryable failures (default: true for GET/DELETE, false otherwise). */
  retry?: boolean;
  maxAttempts?: number;
}

function abortReasonError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("The operation was aborted", "AbortError");
}

function timeoutError(): Error {
  return new DOMException("The operation timed out.", "TimeoutError");
}

export class OpenCodeClient {
  private baseUrlValue: string;
  private passwordValue: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly defaultTimeoutMs: number;
  private readonly jitter: () => number;

  constructor(opts: OpenCodeClientOptions) {
    this.baseUrlValue = opts.baseUrl.replace(/\/+$/u, "");
    this.passwordValue = opts.password;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.sleepFn = opts.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.jitter = opts.jitter ?? Math.random;
  }

  get baseUrl(): string {
    return this.baseUrlValue;
  }

  get password(): string {
    return this.passwordValue;
  }

  rebind(update: { baseUrl?: string; password?: string }): void {
    if (update.baseUrl !== undefined) this.baseUrlValue = update.baseUrl.replace(/\/+$/u, "");
    if (update.password !== undefined) this.passwordValue = update.password;
  }

  authorizationHeader(): string {
    return `Basic ${Buffer.from(`${AUTH_USERNAME}:${this.passwordValue}`, "utf8").toString("base64")}`;
  }

  private baseHeaders(): Record<string, string> {
    return { authorization: this.authorizationHeader() };
  }

  buildUrl(path: string, query?: OcRequestOptions["query"]): string {
    const base = `${this.baseUrlValue}${path.startsWith("/") ? path : `/${path}`}`;
    if (!query) return base;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      params.append(key, String(value));
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  async request<T>(method: string, path: string, options: OcRequestOptions = {}): Promise<T> {
    const upper = method.toUpperCase();
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    const retryAllowed = options.retry ?? (upper === "GET" || upper === "DELETE");
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        return await this.execute<T>(upper, path, options, timeoutMs);
      } catch (err) {
        if (options.signal?.aborted) throw err;
        const canRetry =
          retryAllowed && attempt < maxAttempts && this.isRetryableFailure(err);
        if (!canRetry) throw err;
        const baseDelay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] ?? 750;
        const jitter = Math.floor(this.jitter() * 100);
        await this.sleepWithAbort(baseDelay + jitter, options.signal);
      }
    }
  }

  get<T>(path: string, options: Omit<OcRequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("GET", path, options);
  }

  post<T>(path: string, body?: unknown, options: OcRequestOptions = {}): Promise<T> {
    return this.request<T>("POST", path, { ...options, ...(body !== undefined ? { body } : {}) });
  }

  patch<T>(path: string, body?: unknown, options: OcRequestOptions = {}): Promise<T> {
    return this.request<T>("PATCH", path, { ...options, ...(body !== undefined ? { body } : {}) });
  }

  delete<T>(path: string, options: OcRequestOptions = {}): Promise<T> {
    return this.request<T>("DELETE", path, options);
  }

  async info(signal?: AbortSignal): Promise<OcInfo> {
    const raw = await this.get<unknown>("/api/info", {
      timeoutMs: INFO_TIMEOUT_MS,
      retry: false,
      ...(signal ? { signal } : {}),
    });
    const info = parseOcInfo(raw);
    if (!info) throw new SyntaxError("Invalid /api/info response");
    return info;
  }

  /** Opens the SSE feed (`GET /api/event?types=a&types=b`) with auth and no client-side timeout. */
  async openEventStream(types: readonly string[], signal: AbortSignal): Promise<Response> {
    const params = new URLSearchParams();
    for (const type of types) params.append("types", type);
    const qs = params.toString();
    const url = `${this.baseUrlValue}/api/event${qs ? `?${qs}` : ""}`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: { ...this.baseHeaders(), accept: "text/event-stream" },
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw this.parseHttpError(res.status, text);
    }
    return res;
  }

  private isRetryableFailure(err: unknown): boolean {
    if (err instanceof OpenCodeHttpError) return err.retryable;
    if (err instanceof SyntaxError) return true;
    if (isAbortLike(err)) return isTimeoutLike(err);
    if (err instanceof TypeError) return true;
    const code = isRecord(err) ? asStr(err.code) : "";
    return ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE"].includes(code);
  }

  private async sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return this.sleepFn(ms);
    if (signal.aborted) throw abortReasonError(signal);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };
      const onAbort = () => finish(abortReasonError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      this.sleepFn(ms).then(
        () => finish(),
        (err) => finish(err),
      );
    });
  }

  private async execute<T>(
    method: string,
    path: string,
    options: OcRequestOptions,
    timeoutMs: number,
  ): Promise<T> {
    if (options.signal?.aborted) throw abortReasonError(options.signal);
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = {
      ...this.baseHeaders(),
      accept: "application/json",
    };
    let bodyText: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyText = JSON.stringify(options.body);
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signals: AbortSignal[] = [timeoutSignal];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        signal,
      });
    } catch (err) {
      if (timeoutSignal.aborted && !options.signal?.aborted) throw timeoutError();
      throw err;
    }

    let text: string;
    try {
      text = res.status === 204 || res.status === 205 ? "" : await res.text();
    } catch (err) {
      if (timeoutSignal.aborted && !options.signal?.aborted) throw timeoutError();
      throw err;
    }

    if (!res.ok) throw this.parseHttpError(res.status, text);
    if (text.trim() === "") return undefined as T;
    return JSON.parse(text) as T;
  }

  private parseHttpError(status: number, text: string): OpenCodeHttpError {
    let tag = "HttpError";
    let message = text.trim().slice(0, 500) || `HTTP ${status}`;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        tag = asStr(parsed._tag) || asStr(parsed.code) || tag;
        const msg = asStr(parsed.message);
        if (msg) message = msg;
      }
    } catch {
      // non-JSON error body: keep status + truncated text
    }
    return new OpenCodeHttpError(status, tag, message, text);
  }
}

// ── Location-scoped catalog cache ────────────────────────────────────────────────────────────────────────────────

export interface OcCatalog {
  agents: OcAgentInfo[];
  models: OcModelInfo[];
  defaultModel?: OcModelInfo;
  commands: Command[];
}

interface OcCatalogCacheEntry {
  loadedAt: number;
  value?: OcCatalog;
  pending?: Promise<OcCatalog>;
}

export interface OpenCodeCatalogCacheOptions {
  client: OpenCodeClient;
  now: () => number;
  ttlMs: number;
  maxEntries: number;
}

/** Single-flight, TTL + LRU-bounded cache for location-scoped catalogs (`/api/agent|model|command`). */
export class OpenCodeCatalogCache {
  private readonly cache = new Map<string, OcCatalogCacheEntry>();
  private readonly client: OpenCodeClient;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts: OpenCodeCatalogCacheOptions) {
    this.client = opts.client;
    this.now = opts.now;
    this.ttlMs = opts.ttlMs;
    this.maxEntries = opts.maxEntries;
  }

  async load(dir: string, signal?: AbortSignal): Promise<OcCatalog> {
    const cached = this.cache.get(dir);
    if (cached?.value && this.now() - cached.loadedAt < this.ttlMs) {
      this.cache.delete(dir);
      this.cache.set(dir, cached);
      return cached.value;
    }
    if (cached?.pending) return cached.pending;
    const query = { "location[directory]": dir };
    const pending = (async (): Promise<OcCatalog> => {
      const [agentsRes, modelsRes, defaultRes, commandsRes] = await Promise.all([
        this.client.get<OcDataResponse<unknown>>("/api/agent", { query, ...(signal ? { signal } : {}) }),
        this.client.get<OcDataResponse<unknown>>("/api/model", { query, ...(signal ? { signal } : {}) }),
        this.client
          .get<OcDataResponse<unknown>>("/api/model/default", { query, ...(signal ? { signal } : {}) })
          .catch(() => undefined),
        this.client.get<OcDataResponse<unknown>>("/api/command", { query, ...(signal ? { signal } : {}) }),
      ]);
      const defaultRaw = defaultRes?.data;
      return {
        agents: asArr<OcAgentInfo>(agentsRes?.data),
        models: asArr<OcModelInfo>(modelsRes?.data),
        ...(isRecord(defaultRaw) ? { defaultModel: defaultRaw as unknown as OcModelInfo } : {}),
        commands: mapCommands(asArr<OcCommandInfo>(commandsRes?.data)),
      };
    })();
    this.cache.delete(dir);
    this.cache.set(dir, { loadedAt: 0, pending });
    try {
      const value = await pending;
      this.cache.set(dir, { loadedAt: this.now(), value });
      this.prune();
      return value;
    } catch (err) {
      if (this.cache.get(dir)?.pending === pending) this.cache.delete(dir);
      throw err;
    }
  }

  /** Returns a still-fresh cached catalog without ever triggering a location-scoped request. */
  peek(dir: string): OcCatalog | undefined {
    const entry = this.cache.get(dir);
    if (entry?.value && this.now() - entry.loadedAt < this.ttlMs) return entry.value;
    return undefined;
  }

  clear(): void {
    this.cache.clear();
  }

  delete(dir: string): void {
    this.cache.delete(dir);
  }

  private prune(): void {
    while (this.cache.size > this.maxEntries) {
      const victim = [...this.cache.entries()].find(([, entry]) => entry.value && !entry.pending)?.[0];
      if (!victim) break;
      this.cache.delete(victim);
    }
  }
}
