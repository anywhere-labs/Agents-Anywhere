/**
 * Outbound network proxy configuration, OS system proxy detection, zero-dependency
 * HTTP CONNECT / SOCKS5 tunneling for Node `http`/`https`/`ws`/`fetch`, and isolated
 * per-agent subprocess environment helpers.
 *
 * Isolation invariant:
 * - Connector's Agents Anywhere service proxy NEVER mutates `process.env.HTTP_PROXY`
 *   (or sibling vars), so it can never leak into spawned Agent processes, terminals,
 *   or arbitrary user shells.
 * - Each Agent independently controls its own proxy policy (`system` | `direct` | `custom`),
 *   explicitly clearing inherited host proxy env vars when set to `direct`.
 */

import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable, type Duplex } from "node:stream";
import tls from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ProxyMode = "system" | "direct" | "custom";

export interface ProxyConfig {
  mode: ProxyMode;
  /** Validated proxy URL when `mode === "custom"` (or preserved draft URL when switching modes). */
  url: string | null;
  /** Comma-separated bypass hosts/suffixes (`NO_PROXY` syntax). */
  noProxy: string | null;
}

export interface ProxySettingsWire {
  mode: ProxyMode;
  url: string | null;
  no_proxy: string | null;
}

export const DEFAULT_PROXY_CONFIG: Readonly<ProxyConfig> = Object.freeze({
  mode: "system",
  url: null,
  noProxy: null,
});

export interface DetectedSystemProxy {
  httpUrl: string | null;
  httpsUrl: string | null;
  socksUrl: string | null;
  noProxy: string | null;
  source: "os" | "env" | "none";
}

export type SystemProxyResolver = (options?: { forceRefresh?: boolean }) => Promise<DetectedSystemProxy>;

const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:", "socks:"]);
const SYSTEM_PROXY_CACHE_TTL_MS = 5_000;
const PROXY_CONNECT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 10;

const STANDARD_PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

const PROXY_ENV_KEY_RE = /^(?:http|https|all)_proxy$/i;
const NO_PROXY_ENV_KEY_RE = /^no_proxy$/i;

// ── Validation & normalization ─────────────────────────────────────────────────────────────────────────────────

export function isProxyMode(value: unknown): value is ProxyMode {
  return value === "system" || value === "direct" || value === "custom";
}

export function normalizeNoProxy(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const parts = raw
    .split(/[,;\s]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (parts.length === 0) return null;
  return [...new Set(parts)].join(",");
}

export function validateProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Proxy URL is required when using a custom proxy");
  }
  if (/[\r\n\t\s]/u.test(trimmed)) {
    throw new Error("Proxy URL must not contain whitespace");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Proxy URL must be a valid URL starting with http://, https://, or socks5://");
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error("Proxy URL must start with http://, https://, or socks5://");
  }
  if (!parsed.hostname) {
    throw new Error("Proxy URL must include a host name");
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("Proxy URL port must be between 1 and 65535");
    }
  }
  const protocol = parsed.protocol === "socks:" ? "socks5:" : parsed.protocol;
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@`
      : "";
  const host = parsed.hostname.includes(":") && !parsed.hostname.startsWith("[")
    ? `[${parsed.hostname}]`
    : parsed.hostname;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${protocol}//${auth}${host}${port}`;
}

export function normalizeProxyUrlSoft(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return validateProxyUrl(trimmed);
  } catch {
    return null;
  }
}

export function normalizeProxyConfig(
  raw: Partial<ProxyConfig> | Partial<ProxySettingsWire> | null | undefined,
  fallback: ProxyConfig = DEFAULT_PROXY_CONFIG,
): ProxyConfig {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const mode: ProxyMode = isProxyMode(raw.mode) ? raw.mode : fallback.mode;
  const url = raw.url === undefined ? fallback.url : normalizeProxyUrlSoft(raw.url);
  const rawNoProxy = "noProxy" in raw ? raw.noProxy : "no_proxy" in raw ? raw.no_proxy : undefined;
  const noProxy = rawNoProxy === undefined ? fallback.noProxy : normalizeNoProxy(rawNoProxy);
  if (mode === "custom" && !url) {
    return { mode: "system", url: null, noProxy };
  }
  return { mode, url, noProxy };
}

export function validateProxyConfigInput(input: {
  mode: ProxyMode;
  url?: string | null;
  no_proxy?: string | null;
  noProxy?: string | null;
}): ProxyConfig {
  const mode = input.mode;
  const noProxy = normalizeNoProxy(input.noProxy !== undefined ? input.noProxy : input.no_proxy);
  const trimmedUrl = typeof input.url === "string" ? input.url.trim() : "";
  if (mode === "custom") {
    return {
      mode: "custom",
      url: validateProxyUrl(trimmedUrl),
      noProxy,
    };
  }
  const optionalUrl = trimmedUrl ? validateProxyUrl(trimmedUrl) : null;
  return {
    mode,
    url: optionalUrl,
    noProxy,
  };
}

export function proxyConfigToWire(config: ProxyConfig): ProxySettingsWire {
  return {
    mode: config.mode,
    url: config.url,
    no_proxy: config.noProxy,
  };
}

export function redactProxyUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.password) parsed.password = "***";
    return parsed.toString().replace(/\/$/u, "");
  } catch {
    return raw.replace(/:\/\/([^:@/]+):([^@/]+)@/u, "://$1:***@");
  }
}

// ── Loopback & NO_PROXY matching ───────────────────────────────────────────────────────────────────────────────

export function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  if (!clean) return false;
  if (clean === "localhost" || clean.endsWith(".localhost")) return true;
  if (clean === "::1" || clean === "0:0:0:0:0:0:0:1" || clean === "::ffff:127.0.0.1") return true;
  if (clean === "0.0.0.0" || clean === "::") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(clean)) return true;
  return false;
}

export function shouldBypassProxy(hostname: string, port: number | string | null | undefined, noProxy: string | null): boolean {
  const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  if (!cleanHost) return true;
  if (isLoopbackHost(cleanHost)) return true;
  if (!noProxy) return false;

  const portStr = port !== undefined && port !== null && String(port).trim() !== "" ? String(port).trim() : null;
  const entries = noProxy
    .split(/[,;\s]+/u)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  for (const rawEntry of entries) {
    if (rawEntry === "*") return true;
    if (rawEntry === "<local>") {
      if (!cleanHost.includes(".") && !cleanHost.includes(":")) return true;
      continue;
    }
    let entryHost = rawEntry;
    let entryPort: string | null = null;
    if (rawEntry.startsWith("[")) {
      const closeIdx = rawEntry.indexOf("]");
      if (closeIdx > 0) {
        entryHost = rawEntry.slice(1, closeIdx);
        if (rawEntry[closeIdx + 1] === ":") {
          entryPort = rawEntry.slice(closeIdx + 2);
        }
      }
    } else {
      const colonIdx = rawEntry.lastIndexOf(":");
      if (colonIdx > 0 && rawEntry.indexOf(":") === colonIdx) {
        const maybePort = rawEntry.slice(colonIdx + 1);
        if (/^\d+$/u.test(maybePort)) {
          entryHost = rawEntry.slice(0, colonIdx);
          entryPort = maybePort;
        }
      }
    }
    if (entryPort !== null && portStr !== null && entryPort !== portStr) continue;
    if (entryPort !== null && portStr === null) continue;

    if (entryHost.startsWith("*.")) {
      const suffix = entryHost.slice(2);
      if (cleanHost === suffix || cleanHost.endsWith(`.${suffix}`)) return true;
      continue;
    }
    if (entryHost.startsWith(".")) {
      const suffix = entryHost.slice(1);
      if (cleanHost === suffix || cleanHost.endsWith(`.${suffix}`)) return true;
      continue;
    }
    if (cleanHost === entryHost || cleanHost.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

// ── OS system proxy parsers & detector ─────────────────────────────────────────────────────────────────────────

function formatHostPortUrl(scheme: "http" | "https" | "socks5", host: string, port: string | number): string | null {
  const cleanHost = host.trim();
  const cleanPort = String(port).trim();
  if (!cleanHost || !cleanPort || cleanPort === "0") return null;
  const bracketed = cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
  return normalizeProxyUrlSoft(`${scheme}://${bracketed}:${cleanPort}`);
}

/** Parses `scutil --proxy` stdout on macOS. */
export function parseMacScutilProxy(stdout: string): DetectedSystemProxy {
  const scalars = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (inExceptions) {
      if (line === "}") {
        inExceptions = false;
        continue;
      }
      const match = /^\d+\s*:\s*(.+)$/u.exec(line);
      if (match?.[1]) exceptions.push(match[1].trim());
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/u.test(line)) {
      inExceptions = true;
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/u.exec(line);
    if (kv?.[1] && kv[2]) {
      scalars.set(kv[1], kv[2].trim());
    }
  }

  const httpUrl =
    scalars.get("HTTPEnable") === "1"
      ? formatHostPortUrl("http", scalars.get("HTTPProxy") ?? "", scalars.get("HTTPPort") ?? "")
      : null;
  const httpsUrl =
    scalars.get("HTTPSEnable") === "1"
      ? formatHostPortUrl("http", scalars.get("HTTPSProxy") ?? "", scalars.get("HTTPSPort") ?? "")
      : null;
  const socksUrl =
    scalars.get("SOCKSEnable") === "1"
      ? formatHostPortUrl("socks5", scalars.get("SOCKSProxy") ?? "", scalars.get("SOCKSPort") ?? "")
      : null;
  const noProxy = normalizeNoProxy(exceptions.join(","));

  if (!httpUrl && !httpsUrl && !socksUrl) {
    return { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" };
  }
  return { httpUrl, httpsUrl, socksUrl, noProxy, source: "os" };
}

function normalizeWindowsServerEntry(raw: string, defaultScheme: "http" | "socks5"): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-z0-9+.-]+:\/\//iu.test(trimmed)) {
    return normalizeProxyUrlSoft(trimmed);
  }
  return normalizeProxyUrlSoft(`${defaultScheme}://${trimmed}`);
}

/** Parses `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output. */
export function parseWindowsRegProxy(stdout: string): DetectedSystemProxy {
  let enabled = false;
  let proxyServer = "";
  let proxyOverride = "";

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z_]+\s+(.+)$/iu.exec(rawLine);
    if (!match?.[1] || match[2] === undefined) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim();
    if (key === "proxyenable") {
      enabled = val === "0x1" || val === "1";
    } else if (key === "proxyserver") {
      proxyServer = val;
    } else if (key === "proxyoverride") {
      proxyOverride = val;
    }
  }

  if (!enabled || !proxyServer) {
    return { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" };
  }

  let httpUrl: string | null = null;
  let httpsUrl: string | null = null;
  let socksUrl: string | null = null;

  if (proxyServer.includes("=")) {
    for (const part of proxyServer.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const proto = part.slice(0, idx).trim().toLowerCase();
      const target = part.slice(idx + 1).trim();
      if (proto === "http") httpUrl = normalizeWindowsServerEntry(target, "http");
      else if (proto === "https") httpsUrl = normalizeWindowsServerEntry(target, "http");
      else if (proto === "socks" || proto === "socks5") socksUrl = normalizeWindowsServerEntry(target, "socks5");
    }
  } else {
    const single = normalizeWindowsServerEntry(proxyServer, "http");
    httpUrl = single;
    httpsUrl = single;
  }

  const noProxy = normalizeNoProxy(proxyOverride);
  if (!httpUrl && !httpsUrl && !socksUrl) {
    return { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" };
  }
  return { httpUrl, httpsUrl, socksUrl, noProxy, source: "os" };
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, names: readonly string[]): string | null {
  for (const name of names) {
    const direct = env[name];
    if (typeof direct === "string" && direct.trim()) return direct.trim();
  }
  const lowered = new Set(names.map((n) => n.toLowerCase()));
  for (const [key, value] of Object.entries(env)) {
    if (lowered.has(key.toLowerCase()) && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

/** Parses standard `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` env vars. */
export function parseEnvProxy(env: NodeJS.ProcessEnv = process.env): DetectedSystemProxy {
  const rawHttp = getEnvCaseInsensitive(env, ["HTTP_PROXY", "http_proxy"]);
  const rawHttps = getEnvCaseInsensitive(env, ["HTTPS_PROXY", "https_proxy"]);
  const rawAll = getEnvCaseInsensitive(env, ["ALL_PROXY", "all_proxy"]);
  const rawNoProxy = getEnvCaseInsensitive(env, ["NO_PROXY", "no_proxy"]);

  const httpUrl = rawHttp ? normalizeProxyUrlSoft(rawHttp) : null;
  const httpsUrl = rawHttps ? normalizeProxyUrlSoft(rawHttps) : null;
  const allUrl = rawAll ? normalizeProxyUrlSoft(rawAll) : null;
  const socksUrl =
    allUrl && (allUrl.startsWith("socks5:") || allUrl.startsWith("socks5h:"))
      ? allUrl
      : null;
  const effectiveHttp = httpUrl ?? (allUrl && !socksUrl ? allUrl : null);
  const effectiveHttps = httpsUrl ?? (allUrl && !socksUrl ? allUrl : null);
  const noProxy = normalizeNoProxy(rawNoProxy);

  if (!effectiveHttp && !effectiveHttps && !socksUrl) {
    return { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy, source: "none" };
  }
  return {
    httpUrl: effectiveHttp,
    httpsUrl: effectiveHttps,
    socksUrl,
    noProxy,
    source: "env",
  };
}

async function detectLinuxGnomeProxy(): Promise<DetectedSystemProxy | null> {
  try {
    const { stdout: modeOut } = await execFileAsync("gsettings", ["get", "org.gnome.system.proxy", "mode"], {
      timeout: 1500,
    });
    if (modeOut.trim().replace(/^'|'$/gu, "") !== "manual") return null;

    const readStr = async (schema: string, key: string): Promise<string> => {
      try {
        const { stdout } = await execFileAsync("gsettings", ["get", schema, key], { timeout: 1500 });
        return stdout.trim().replace(/^'|'$/gu, "");
      } catch {
        return "";
      }
    };
    const [httpHost, httpPort, httpsHost, httpsPort, socksHost, socksPort, ignoreRaw] = await Promise.all([
      readStr("org.gnome.system.proxy.http", "host"),
      readStr("org.gnome.system.proxy.http", "port"),
      readStr("org.gnome.system.proxy.https", "host"),
      readStr("org.gnome.system.proxy.https", "port"),
      readStr("org.gnome.system.proxy.socks", "host"),
      readStr("org.gnome.system.proxy.socks", "port"),
      readStr("org.gnome.system.proxy", "ignore-hosts"),
    ]);
    const httpUrl = formatHostPortUrl("http", httpHost, httpPort);
    const httpsUrl = formatHostPortUrl("http", httpsHost, httpsPort);
    const socksUrl = formatHostPortUrl("socks5", socksHost, socksPort);
    const ignoreHosts = ignoreRaw
      .replace(/^\[|\]$/gu, "")
      .split(",")
      .map((s) => s.trim().replace(/^'|'$/gu, ""))
      .filter(Boolean)
      .join(",");
    const noProxy = normalizeNoProxy(ignoreHosts);
    if (!httpUrl && !httpsUrl && !socksUrl) return null;
    return { httpUrl, httpsUrl, socksUrl, noProxy, source: "os" };
  } catch {
    return null;
  }
}

let cachedSystemProxy: { value: DetectedSystemProxy; expiresAtMs: number } | null = null;
let inFlightSystemProxy: Promise<DetectedSystemProxy> | null = null;

export function clearSystemProxyCache(): void {
  cachedSystemProxy = null;
}

export async function detectSystemProxy(options?: {
  forceRefresh?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<DetectedSystemProxy> {
  const customQuery = options?.env !== undefined || options?.platform !== undefined;
  if (!customQuery && !options?.forceRefresh && cachedSystemProxy && cachedSystemProxy.expiresAtMs > Date.now()) {
    return cachedSystemProxy.value;
  }
  if (!customQuery && !options?.forceRefresh && inFlightSystemProxy) {
    return inFlightSystemProxy;
  }

  const run = (async (): Promise<DetectedSystemProxy> => {
    const platform = options?.platform ?? process.platform;
    const env = options?.env ?? process.env;
    let detected: DetectedSystemProxy | null = null;

    if (platform === "darwin") {
      try {
        const { stdout } = await execFileAsync("scutil", ["--proxy"], { timeout: 2000 });
        const parsed = parseMacScutilProxy(stdout);
        if (parsed.source !== "none") detected = parsed;
      } catch {
        // Ignore OS probe failure and fall back to env.
      }
    } else if (platform === "win32") {
      try {
        const { stdout } = await execFileAsync(
          "reg",
          ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
          { timeout: 2000, windowsHide: true },
        );
        const parsed = parseWindowsRegProxy(stdout);
        if (parsed.source !== "none") detected = parsed;
      } catch {
        // Ignore OS probe failure and fall back to env.
      }
    } else if (platform === "linux") {
      const envParsed = parseEnvProxy(env);
      if (envParsed.source !== "none") {
        detected = envParsed;
      } else {
        detected = await detectLinuxGnomeProxy();
      }
    }

    const result = detected ?? parseEnvProxy(env);
    if (!customQuery) {
      cachedSystemProxy = { value: result, expiresAtMs: Date.now() + SYSTEM_PROXY_CACHE_TTL_MS };
    }
    return result;
  })();

  if (!customQuery) {
    inFlightSystemProxy = run.finally(() => {
      if (inFlightSystemProxy === run) inFlightSystemProxy = null;
    });
    return inFlightSystemProxy;
  }
  return run;
}

// ── Effective proxy resolution ─────────────────────────────────────────────────────────────────────────────────

export function resolveProxyUrlForTarget(
  config: ProxyConfig,
  target: { protocol: string; hostname: string; port?: string | number | null },
  systemProxy: DetectedSystemProxy,
): string | null {
  if (config.mode === "direct") return null;

  const effectiveNoProxy = config.mode === "custom" ? config.noProxy : systemProxy.noProxy;
  if (shouldBypassProxy(target.hostname, target.port, effectiveNoProxy)) {
    return null;
  }

  if (config.mode === "custom") {
    return config.url;
  }

  const proto = target.protocol.toLowerCase();
  if (proto === "https:" || proto === "wss:") {
    return systemProxy.httpsUrl ?? systemProxy.httpUrl ?? systemProxy.socksUrl ?? null;
  }
  return systemProxy.httpUrl ?? systemProxy.httpsUrl ?? systemProxy.socksUrl ?? null;
}

/** Resolves a proxy URL usable by `frpc`'s `transport.proxyURL` (`http://` or `socks5://`). */
export function resolveFrpcProxyUrl(
  config: ProxyConfig,
  targetHost: string,
  targetPort: number,
  systemProxy: DetectedSystemProxy,
): string | null {
  const url = resolveProxyUrlForTarget(config, { protocol: "https:", hostname: targetHost, port: targetPort }, systemProxy);
  if (!url) return null;
  if (url.startsWith("http://") || url.startsWith("socks5://") || url.startsWith("socks5h://")) {
    return url.replace(/^socks5h:\/\//u, "socks5://");
  }
  return null;
}

// ── Agent subprocess environment builder ───────────────────────────────────────────────────────────────────────

function mergeNoProxyStrings(...values: Array<string | null | undefined>): string {
  const base = ["localhost", "127.0.0.1", "::1"];
  const all = [...base];
  for (const val of values) {
    if (!val) continue;
    for (const part of val.split(/[,;\s]+/u)) {
      const trimmed = part.trim();
      if (trimmed && !all.includes(trimmed)) all.push(trimmed);
    }
  }
  return all.join(",");
}

/**
 * Builds an environment overlay for an Agent subprocess from its per-agent `ProxyConfig`.
 *
 * Keys set to `undefined` explicitly override and remove inherited host `process.env` proxy
 * variables even after `@anywhere-labs/aap`'s `sanitizeChildEnv(process.env, env)` runs.
 */
export function buildAgentProxyEnvOverlay(
  baseEnv: NodeJS.ProcessEnv,
  config: ProxyConfig,
  systemProxy: DetectedSystemProxy,
): NodeJS.ProcessEnv {
  const overlay: NodeJS.ProcessEnv = {};

  const clearInheritedProxyKeys = () => {
    for (const key of STANDARD_PROXY_ENV_KEYS) {
      overlay[key] = undefined;
    }
    for (const key of Object.keys(baseEnv)) {
      if (PROXY_ENV_KEY_RE.test(key)) {
        overlay[key] = undefined;
      }
    }
  };

  const clearInheritedNoProxyKeys = () => {
    overlay.NO_PROXY = undefined;
    overlay.no_proxy = undefined;
    for (const key of Object.keys(baseEnv)) {
      if (NO_PROXY_ENV_KEY_RE.test(key)) {
        overlay[key] = undefined;
      }
    }
  };

  if (config.mode === "direct") {
    clearInheritedProxyKeys();
    clearInheritedNoProxyKeys();
    overlay.NO_PROXY = "*";
    overlay.no_proxy = "*";
    return overlay;
  }

  if (config.mode === "custom" && config.url) {
    clearInheritedProxyKeys();
    clearInheritedNoProxyKeys();
    for (const key of STANDARD_PROXY_ENV_KEYS) {
      overlay[key] = config.url;
    }
    const noProxy = mergeNoProxyStrings(config.noProxy);
    overlay.NO_PROXY = noProxy;
    overlay.no_proxy = noProxy;
    return overlay;
  }

  // `system` mode:
  // If OS GUI proxy is active (macOS scutil / Windows Registry / GNOME), inject it so CLI agents
  // that only read env vars honor the OS system proxy. If only shell env is active or none is active,
  // preserve inherited shell env without inventing proxy vars.
  if (systemProxy.source === "os") {
    clearInheritedProxyKeys();
    clearInheritedNoProxyKeys();
    const httpVal = systemProxy.httpUrl ?? systemProxy.httpsUrl ?? systemProxy.socksUrl;
    const httpsVal = systemProxy.httpsUrl ?? systemProxy.httpUrl ?? systemProxy.socksUrl;
    const allVal = systemProxy.socksUrl ?? systemProxy.httpsUrl ?? systemProxy.httpUrl;
    if (httpVal) {
      overlay.HTTP_PROXY = httpVal;
      overlay.http_proxy = httpVal;
    }
    if (httpsVal) {
      overlay.HTTPS_PROXY = httpsVal;
      overlay.https_proxy = httpsVal;
    }
    if (allVal) {
      overlay.ALL_PROXY = allVal;
      overlay.all_proxy = allVal;
    }
    const noProxy = mergeNoProxyStrings(systemProxy.noProxy);
    overlay.NO_PROXY = noProxy;
    overlay.no_proxy = noProxy;
  }
  return overlay;
}

export function compactEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

export function applyAgentProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  config: ProxyConfig,
  systemProxy: DetectedSystemProxy,
  explicitEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    ...buildAgentProxyEnvOverlay(baseEnv, config, systemProxy),
    ...(explicitEnv ?? {}),
  };
}

/**
 * Builds an environment map for newly opened interactive terminals (`aa.v3.Terminals/create`)
 * and one-shot commands (`aa.v3.Terminals/exec_command`).
 *
 * Unlike `applyAgentProxyEnv`:
 * - `"direct"` means "do not inject AA proxy (keep native shell default)" — it leaves the
 *   inherited shell environment completely untouched instead of stripping shell rc variables.
 * - `"system"` injects OS GUI proxy (`scutil` / Windows Registry / GNOME) when active, and
 *   otherwise leaves the inherited shell environment untouched.
 * - `"custom"` injects the configured proxy URL and bypass list across standard proxy keys.
 * - Always returns a `Record<string, string>` (no `undefined` values) safe for `node-pty`.
 */
export function applyTerminalProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  config: ProxyConfig,
  systemProxy: DetectedSystemProxy,
  explicitEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  if (config.mode === "direct") {
    return compactEnv({ ...baseEnv, ...(explicitEnv ?? {}) });
  }
  return compactEnv(applyAgentProxyEnv(baseEnv, config, systemProxy, explicitEnv));
}

// ── Zero-dependency HTTP CONNECT & SOCKS5 socket tunneling ────────────────────────────────────────────────────

function defaultPortForProtocol(protocol: string): number {
  const p = protocol.toLowerCase();
  if (p === "https:" || p === "wss:") return 443;
  if (p === "socks5:" || p === "socks5h:" || p === "socks:") return 1080;
  return 80;
}

function buildProxyAuthHeader(proxy: URL): string | null {
  if (!proxy.username && !proxy.password) return null;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function readExactBytes(socket: net.Socket, count: number, bufferRef: { buf: Buffer }): Promise<Buffer> {
  if (bufferRef.buf.length >= count) {
    const out = bufferRef.buf.subarray(0, count);
    bufferRef.buf = bufferRef.buf.subarray(count);
    return Promise.resolve(out);
  }
  return new Promise<Buffer>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      bufferRef.buf = Buffer.concat([bufferRef.buf, chunk]);
      if (bufferRef.buf.length >= count) {
        cleanup();
        const out = bufferRef.buf.subarray(0, count);
        bufferRef.buf = bufferRef.buf.subarray(count);
        resolve(out);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Proxy connection closed during SOCKS5 handshake"));
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      socket.off("end", onClose);
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once("end", onClose);
  });
}

function connectHttpTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Proxy connection aborted"));
      return;
    }
    const proxyHost = proxy.hostname.replace(/^\[|\]$/gu, "");
    const proxyPort = proxy.port ? Number(proxy.port) : defaultPortForProtocol(proxy.protocol);
    const socket: net.Socket =
      proxy.protocol === "https:"
        ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
        : net.connect({ host: proxyHost, port: proxyPort });

    let settled = false;
    let rawBuf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      fail(new Error(`Proxy CONNECT timed out (${redactProxyUrl(proxy.toString())})`));
    }, PROXY_CONNECT_TIMEOUT_MS);
    timer.unref?.();

    const onAbort = () => fail(new Error("Proxy connection aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("connect", onConnect);
      socket.off("secureConnect", onConnect);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      socket.off("end", onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("Proxy closed connection before CONNECT completed"));

    const formattedTarget = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const authHeader = buildProxyAuthHeader(proxy);

    const onConnect = () => {
      const lines = [
        `CONNECT ${formattedTarget} HTTP/1.1`,
        `Host: ${formattedTarget}`,
        "Proxy-Connection: Keep-Alive",
      ];
      if (authHeader) lines.push(`Proxy-Authorization: ${authHeader}`);
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    };

    const onData = (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (rawBuf.length > 65_536) {
        fail(new Error("Proxy CONNECT response headers exceeded 64 KiB"));
        return;
      }
      const headerEnd = rawBuf.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;

      const headerBlock = rawBuf.subarray(0, headerEnd).toString("latin1");
      const remainder = rawBuf.subarray(headerEnd + 4);
      const statusLine = headerBlock.split("\r\n", 1)[0] ?? "";
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/u.exec(statusLine);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`Proxy CONNECT rejected with ${statusLine || "invalid status"}`));
        return;
      }

      settled = true;
      cleanup();
      if (remainder.length > 0) {
        socket.unshift(remainder);
      }
      resolve(socket);
    };

    if (proxy.protocol === "https:") {
      socket.once("secureConnect", onConnect);
    } else {
      socket.once("connect", onConnect);
    }
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once("end", onClose);
  });
}

async function connectSocks5Tunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) throw new Error("Proxy connection aborted");
  const proxyHost = proxy.hostname.replace(/^\[|\]$/gu, "");
  const proxyPort = proxy.port ? Number(proxy.port) : 1080;

  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect({ host: proxyHost, port: proxyPort });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`SOCKS5 proxy connection timed out (${redactProxyUrl(proxy.toString())})`));
    }, PROXY_CONNECT_TIMEOUT_MS);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      s.destroy();
      reject(new Error("Proxy connection aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    s.once("connect", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(s);
    });
    s.once("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      s.destroy();
      reject(err);
    });
  });

  const bufferRef = { buf: Buffer.alloc(0) };
  const timer = setTimeout(() => {
    socket.destroy(new Error(`SOCKS5 proxy handshake timed out (${redactProxyUrl(proxy.toString())})`));
  }, PROXY_CONNECT_TIMEOUT_MS);
  timer.unref?.();
  const onAbort = () => socket.destroy(new Error("Proxy connection aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const methodReply = await readExactBytes(socket, 2, bufferRef);
    if (methodReply[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 version reply: ${methodReply[0]}`);
    }
    const chosenMethod = methodReply[1];
    if (chosenMethod === 0xff) {
      throw new Error("SOCKS5 proxy rejected authentication methods");
    }
    if (chosenMethod === 0x02) {
      const userBuf = Buffer.from(decodeURIComponent(proxy.username), "utf8");
      const passBuf = Buffer.from(decodeURIComponent(proxy.password), "utf8");
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error("SOCKS5 username or password exceeds 255 bytes");
      }
      socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
      const authReply = await readExactBytes(socket, 2, bufferRef);
      if (authReply[1] !== 0x00) {
        throw new Error("SOCKS5 proxy authentication failed");
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${chosenMethod}`);
    }

    const cleanHost = targetHost.replace(/^\[|\]$/gu, "");
    const ipVersion = net.isIP(cleanHost);
    let addrPart: Buffer;
    let atyp: number;
    if (ipVersion === 4) {
      atyp = 0x01;
      addrPart = Buffer.from(cleanHost.split(".").map((n) => Number(n)));
    } else {
      atyp = 0x03;
      const hostBuf = Buffer.from(cleanHost, "utf8");
      if (hostBuf.length > 255) throw new Error("Target host exceeds SOCKS5 domain length limit");
      addrPart = Buffer.concat([Buffer.from([hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrPart, portBuf]));

    const replyHead = await readExactBytes(socket, 4, bufferRef);
    if (replyHead[0] !== 0x05) {
      throw new Error("Invalid SOCKS5 connect response");
    }
    if (replyHead[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed with reply code 0x${replyHead[1]?.toString(16)}`);
    }
    const replyAtyp = replyHead[3];
    if (replyAtyp === 0x01) {
      await readExactBytes(socket, 4 + 2, bufferRef);
    } else if (replyAtyp === 0x04) {
      await readExactBytes(socket, 16 + 2, bufferRef);
    } else if (replyAtyp === 0x03) {
      const lenBuf = await readExactBytes(socket, 1, bufferRef);
      await readExactBytes(socket, (lenBuf[0] ?? 0) + 2, bufferRef);
    } else {
      throw new Error(`Unknown SOCKS5 reply address type: ${replyAtyp}`);
    }

    if (bufferRef.buf.length > 0) {
      socket.unshift(bufferRef.buf);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function connectThroughProxy(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const parsed = new URL(proxyUrl);
  if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:" || parsed.protocol === "socks:") {
    return connectSocks5Tunnel(parsed, targetHost, targetPort, signal);
  }
  return connectHttpTunnel(parsed, targetHost, targetPort, signal);
}

// ── Proxy-routing Node HTTP/HTTPS agents (drives `ws` / `meshcall` transparently) ─────────────────────────────

interface AgentCreateConnectionOptions {
  host?: string;
  hostname?: string;
  port?: number | string;
  path?: string;
  servername?: string;
  rejectUnauthorized?: boolean;
  ca?: tls.ConnectionOptions["ca"];
  cert?: tls.ConnectionOptions["cert"];
  key?: tls.ConnectionOptions["key"];
  ALPNProtocols?: tls.ConnectionOptions["ALPNProtocols"];
  signal?: AbortSignal;
}

export class ProxyRoutingHttpAgent extends http.Agent {
  readonly #getConfig: () => ProxyConfig;
  readonly #resolveSystemProxy: SystemProxyResolver;

  constructor(
    getConfig: () => ProxyConfig,
    options?: {
      systemProxyResolver?: SystemProxyResolver;
      keepAlive?: boolean;
    },
  ) {
    super({ keepAlive: options?.keepAlive ?? false });
    this.#getConfig = getConfig;
    this.#resolveSystemProxy = options?.systemProxyResolver ?? detectSystemProxy;
  }

  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    // Unix sockets / named pipes never go through a network proxy.
    const opts = options as AgentCreateConnectionOptions;
    if (opts.path) {
      return http.Agent.prototype.createConnection.call(this, options, callback);
    }
    const host = opts.hostname ?? opts.host ?? "localhost";
    const port = Number(opts.port ?? 80);
    if (isLoopbackHost(host) || !callback) {
      return http.Agent.prototype.createConnection.call(this, options, callback);
    }

    const config = this.#getConfig();
    if (config.mode === "direct") {
      return http.Agent.prototype.createConnection.call(this, options, callback);
    }

    void (async () => {
      try {
        const systemProxy = config.mode === "system"
          ? await this.#resolveSystemProxy()
          : { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" as const };
        const proxyUrl = resolveProxyUrlForTarget(config, { protocol: "http:", hostname: host, port }, systemProxy);
        if (!proxyUrl) {
          const direct = net.connect({ host, port });
          callback(null, direct);
          return;
        }
        const tunneled = await connectThroughProxy(proxyUrl, host, port, opts.signal);
        callback(null, tunneled);
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)), undefined as unknown as Duplex);
      }
    })();
    return undefined;
  }
}

export class ProxyRoutingHttpsAgent extends https.Agent {
  readonly #getConfig: () => ProxyConfig;
  readonly #resolveSystemProxy: SystemProxyResolver;

  constructor(
    getConfig: () => ProxyConfig,
    options?: {
      systemProxyResolver?: SystemProxyResolver;
      keepAlive?: boolean;
    },
  ) {
    super({ keepAlive: options?.keepAlive ?? false });
    this.#getConfig = getConfig;
    this.#resolveSystemProxy = options?.systemProxyResolver ?? detectSystemProxy;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const opts = options as AgentCreateConnectionOptions;
    if (opts.path) {
      return https.Agent.prototype.createConnection.call(this, options, callback);
    }
    const host = opts.hostname ?? opts.host ?? "localhost";
    const port = Number(opts.port ?? 443);
    if (isLoopbackHost(host) || !callback) {
      return https.Agent.prototype.createConnection.call(this, options, callback);
    }

    const config = this.#getConfig();
    if (config.mode === "direct") {
      return https.Agent.prototype.createConnection.call(this, options, callback);
    }

    void (async () => {
      try {
        const systemProxy = config.mode === "system"
          ? await this.#resolveSystemProxy()
          : { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" as const };
        const proxyUrl = resolveProxyUrlForTarget(config, { protocol: "https:", hostname: host, port }, systemProxy);
        if (!proxyUrl) {
          const direct = tls.connect({
            host,
            port,
            servername: opts.servername ?? (net.isIP(host) ? undefined : host),
            ...(opts.rejectUnauthorized !== undefined ? { rejectUnauthorized: opts.rejectUnauthorized } : {}),
            ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
            ...(opts.cert !== undefined ? { cert: opts.cert } : {}),
            ...(opts.key !== undefined ? { key: opts.key } : {}),
            ...(opts.ALPNProtocols !== undefined ? { ALPNProtocols: opts.ALPNProtocols } : {}),
          });
          callback(null, direct);
          return;
        }
        const tunneled = await connectThroughProxy(proxyUrl, host, port, opts.signal);
        const tlsSocket = tls.connect({
          socket: tunneled,
          servername: opts.servername ?? (net.isIP(host) ? undefined : host),
          ...(opts.rejectUnauthorized !== undefined ? { rejectUnauthorized: opts.rejectUnauthorized } : {}),
          ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
          ...(opts.cert !== undefined ? { cert: opts.cert } : {}),
          ...(opts.key !== undefined ? { key: opts.key } : {}),
          ...(opts.ALPNProtocols !== undefined ? { ALPNProtocols: opts.ALPNProtocols } : {}),
        });
        callback(null, tlsSocket);
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)), undefined as unknown as Duplex);
      }
    })();
    return undefined;
  }
}

interface GlobalProxyLease {
  getConfig: () => ProxyConfig;
  systemProxyResolver: SystemProxyResolver;
}

type RawRequestFn = (this: unknown, ...args: unknown[]) => http.ClientRequest;

interface ProxyCandidateRequestOptions {
  agent?: unknown;
  createConnection?: unknown;
  host?: unknown;
  hostname?: unknown;
  headers?: unknown;
  socketPath?: unknown;
}

/**
 * `ws` always supplies its own `createConnection` (and `meshcall` does not pass
 * an `agent`), which makes Node bypass `http(s).globalAgent` entirely. Detect
 * those remote WebSocket upgrade requests so the request hook can attach the
 * installed proxy-routing agent; loopback, socket/pipe, explicit-agent and
 * non-WebSocket requests are left untouched.
 */
function isRemoteWebSocketUpgradeOptions(options: ProxyCandidateRequestOptions): boolean {
  if (options.agent !== undefined || typeof options.createConnection !== "function") return false;
  if (typeof options.socketPath === "string" && options.socketPath.length > 0) return false;
  const rawHost =
    typeof options.hostname === "string"
      ? options.hostname
      : typeof options.host === "string"
        ? options.host
        : "";
  if (!rawHost || isLoopbackHost(rawHost)) return false;

  const headers = options.headers;
  if (!headers || typeof headers !== "object") return false;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== "upgrade") continue;
    const values = Array.isArray(value) ? value : [value];
    if (values.some((item) => String(item).toLowerCase() === "websocket")) return true;
  }
  return false;
}

function wrapRequestWithProxyAgent(original: RawRequestFn, getAgent: () => http.Agent | null): RawRequestFn {
  return function proxiedRequest(this: unknown, ...args: unknown[]): http.ClientRequest {
    const first = args[0];
    if (first && typeof first === "object" && isRemoteWebSocketUpgradeOptions(first as ProxyCandidateRequestOptions)) {
      const agent = getAgent();
      if (agent) {
        args[0] = { ...(first as Record<string, unknown>), agent };
      }
    }
    return original.apply(this, args);
  };
}

const activeGlobalLeases: GlobalProxyLease[] = [];
let savedHttpGlobalAgent: http.Agent | null = null;
let savedHttpsGlobalAgent: https.Agent | null = null;
let savedHttpRequest: RawRequestFn | null = null;
let savedHttpsRequest: RawRequestFn | null = null;
let installedHttpAgent: ProxyRoutingHttpAgent | null = null;
let installedHttpsAgent: ProxyRoutingHttpsAgent | null = null;

/**
 * Installs a reversible process-wide HTTP/HTTPS globalAgent + request hook so `meshcall`'s `ws`
 * cloud tunnels honor Connector's service proxy without mutating `process.env`.
 * Loopback hosts (`127.0.0.1`, `localhost`, `::1`) always bypass the proxy.
 */
export function installGlobalServiceProxyAgents(
  getConfig: () => ProxyConfig,
  options?: { systemProxyResolver?: SystemProxyResolver },
): () => void {
  const lease: GlobalProxyLease = {
    getConfig,
    systemProxyResolver: options?.systemProxyResolver ?? detectSystemProxy,
  };
  activeGlobalLeases.push(lease);

  if (!installedHttpAgent || !installedHttpsAgent) {
    savedHttpGlobalAgent = http.globalAgent;
    savedHttpsGlobalAgent = https.globalAgent;
    const currentConfig = () => activeGlobalLeases[activeGlobalLeases.length - 1]?.getConfig() ?? DEFAULT_PROXY_CONFIG;
    const currentResolver: SystemProxyResolver = (opts) =>
      (activeGlobalLeases[activeGlobalLeases.length - 1]?.systemProxyResolver ?? detectSystemProxy)(opts);
    installedHttpAgent = new ProxyRoutingHttpAgent(currentConfig, { systemProxyResolver: currentResolver });
    installedHttpsAgent = new ProxyRoutingHttpsAgent(currentConfig, { systemProxyResolver: currentResolver });
    http.globalAgent = installedHttpAgent;
    https.globalAgent = installedHttpsAgent;
    savedHttpRequest = http.request as unknown as RawRequestFn;
    savedHttpsRequest = https.request as unknown as RawRequestFn;
    http.request = wrapRequestWithProxyAgent(savedHttpRequest, () => installedHttpAgent) as unknown as typeof http.request;
    https.request = wrapRequestWithProxyAgent(savedHttpsRequest, () => installedHttpsAgent) as unknown as typeof https.request;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const idx = activeGlobalLeases.indexOf(lease);
    if (idx !== -1) activeGlobalLeases.splice(idx, 1);
    if (activeGlobalLeases.length === 0 && savedHttpGlobalAgent && savedHttpsGlobalAgent) {
      http.globalAgent = savedHttpGlobalAgent;
      https.globalAgent = savedHttpsGlobalAgent;
      if (savedHttpRequest) http.request = savedHttpRequest as unknown as typeof http.request;
      if (savedHttpsRequest) https.request = savedHttpsRequest as unknown as typeof https.request;
      installedHttpAgent?.destroy();
      installedHttpsAgent?.destroy();
      installedHttpAgent = null;
      installedHttpsAgent = null;
      savedHttpGlobalAgent = null;
      savedHttpsGlobalAgent = null;
      savedHttpRequest = null;
      savedHttpsRequest = null;
    }
  };
}

// ── Proxy-aware Fetch wrapper ──────────────────────────────────────────────────────────────────────────────────

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function incomingHeadersToHeaders(raw: http.IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) out.append(key, item);
    } else {
      out.set(key, value);
    }
  }
  return out;
}

async function writeBodyToRequest(req: http.ClientRequest, body: RequestInit["body"], signal?: AbortSignal | null): Promise<void> {
  if (body === null || body === undefined) {
    req.end();
    return;
  }
  if (typeof body === "string") {
    req.end(body);
    return;
  }
  if (body instanceof Uint8Array) {
    req.end(body);
    return;
  }
  if (body instanceof ArrayBuffer) {
    req.end(Buffer.from(body));
    return;
  }
  if (ArrayBuffer.isView(body)) {
    req.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
    return;
  }
  if (body instanceof URLSearchParams) {
    req.end(body.toString());
    return;
  }
  if (body instanceof Blob) {
    const ab = await body.arrayBuffer();
    req.end(Buffer.from(ab));
    return;
  }
  if (body instanceof ReadableStream) {
    const nodeStream = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
    const onAbort = () => nodeStream.destroy(new Error("Request aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    await new Promise<void>((resolve, reject) => {
      nodeStream.on("error", reject);
      req.on("error", reject);
      req.on("finish", resolve);
      nodeStream.pipe(req);
    }).finally(() => {
      signal?.removeEventListener("abort", onAbort);
    });
    return;
  }
  throw new Error("Unsupported request body type for proxied fetch");
}

function executeProxiedHttpRequest(
  targetUrl: URL,
  proxyUrl: string,
  method: string,
  headers: Record<string, string>,
  body: RequestInit["body"],
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted."));
      return;
    }

    const proxy = new URL(proxyUrl);
    const isHttpsTarget = targetUrl.protocol === "https:";
    const isSocksProxy =
      proxy.protocol === "socks5:" || proxy.protocol === "socks5h:" || proxy.protocol === "socks:";
    const targetHost = targetUrl.hostname.replace(/^\[|\]$/gu, "");
    const targetPort = targetUrl.port ? Number(targetUrl.port) : defaultPortForProtocol(targetUrl.protocol);

    const requestHeaders: Record<string, string> = { ...headers };
    if (!Object.keys(requestHeaders).some((k) => k.toLowerCase() === "host")) {
      requestHeaders.host = targetUrl.host;
    }

    let req: http.ClientRequest;
    let ephemeralAgent: http.Agent | https.Agent | null = null;

    if (!isHttpsTarget && !isSocksProxy) {
      // Plain HTTP over HTTP/HTTPS proxy: send absolute-form URI directly to proxy.
      const authHeader = buildProxyAuthHeader(proxy);
      if (authHeader) requestHeaders["proxy-authorization"] = authHeader;
      const proxyHost = proxy.hostname.replace(/^\[|\]$/gu, "");
      const proxyPort = proxy.port ? Number(proxy.port) : defaultPortForProtocol(proxy.protocol);
      const reqOptions: http.RequestOptions = {
        protocol: proxy.protocol,
        hostname: proxyHost,
        port: proxyPort,
        method,
        path: targetUrl.toString(),
        headers: requestHeaders,
        agent: false,
      };
      req = proxy.protocol === "https:" ? https.request(reqOptions) : http.request(reqOptions);
    } else {
      // HTTPS target or SOCKS5 proxy: establish tunnel first.
      const singleConfig: ProxyConfig = { mode: "custom", url: proxyUrl, noProxy: null };
      ephemeralAgent = isHttpsTarget
        ? new ProxyRoutingHttpsAgent(() => singleConfig)
        : new ProxyRoutingHttpAgent(() => singleConfig);
      const reqOptions: https.RequestOptions = {
        protocol: targetUrl.protocol,
        hostname: targetHost,
        port: targetPort,
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: requestHeaders,
        agent: ephemeralAgent,
      };
      req = isHttpsTarget ? https.request(reqOptions) : http.request(reqOptions);
    }

    const destroyAgent = () => {
      ephemeralAgent?.destroy();
      ephemeralAgent = null;
    };

    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error("The operation was aborted.");
      req.destroy(err);
      destroyAgent();
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      destroyAgent();
      reject(err);
    });

    req.once("response", (res) => {
      signal?.removeEventListener("abort", onAbort);
      res.once("close", destroyAgent);
      res.once("end", destroyAgent);
      const status = res.statusCode ?? 500;
      const responseHeaders = incomingHeadersToHeaders(res.headers);
      const nullBody = status === 204 || status === 205 || status === 304 || method.toUpperCase() === "HEAD";
      if (nullBody) {
        res.resume();
      }
      const webBody = nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      const response = new Response(webBody, {
        status,
        statusText: res.statusMessage ?? "",
        headers: responseHeaders,
      });
      Object.defineProperty(response, "url", { value: targetUrl.toString(), configurable: true });
      resolve(response);
    });

    void writeBodyToRequest(req, body, signal).catch((err) => {
      signal?.removeEventListener("abort", onAbort);
      req.destroy(err instanceof Error ? err : new Error(String(err)));
      reject(err);
    });
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function createProxyFetch(
  getConfig: () => ProxyConfig,
  options?: {
    baseFetch?: typeof fetch;
    systemProxyResolver?: SystemProxyResolver;
  },
): typeof fetch {
  const baseFetch = options?.baseFetch ?? globalThis.fetch;
  const resolveSystem = options?.systemProxyResolver ?? detectSystemProxy;

  return async function proxyAwareFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const initialRequest = input instanceof Request ? input : null;
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let currentUrl = new URL(rawUrl);
    let currentMethod = (init?.method ?? initialRequest?.method ?? "GET").toUpperCase();
    const headers = new Headers(initialRequest?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    let currentBody: RequestInit["body"] = init?.body ?? (initialRequest?.body as RequestInit["body"] ?? null);
    const redirectMode = init?.redirect ?? initialRequest?.redirect ?? "follow";
    const signal = init?.signal ?? initialRequest?.signal;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const config = getConfig();
      const systemProxy =
        config.mode === "system"
          ? await resolveSystem()
          : { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" as const };
      const proxyUrl = resolveProxyUrlForTarget(
        config,
        {
          protocol: currentUrl.protocol,
          hostname: currentUrl.hostname,
          port: currentUrl.port || defaultPortForProtocol(currentUrl.protocol),
        },
        systemProxy,
      );

      if (!proxyUrl) {
        if (hop === 0 && input instanceof Request && !init) {
          return baseFetch(input);
        }
        return baseFetch(currentUrl.toString(), {
          ...(init ?? {}),
          method: currentMethod,
          headers,
          body: currentMethod === "GET" || currentMethod === "HEAD" ? undefined : currentBody,
          redirect: redirectMode,
          ...(signal ? { signal } : {}),
        });
      }

      const response = await executeProxiedHttpRequest(
        currentUrl,
        proxyUrl,
        currentMethod,
        headersToRecord(headers),
        currentMethod === "GET" || currentMethod === "HEAD" ? null : currentBody,
        signal,
      );

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      const location = response.headers.get("location");
      if (!location || redirectMode === "manual") {
        return response;
      }
      if (redirectMode === "error") {
        void response.body?.cancel().catch(() => undefined);
        throw new TypeError(`Unexpected redirect (${response.status}) while fetching ${currentUrl.toString()}`);
      }
      if (hop === MAX_REDIRECTS) {
        void response.body?.cancel().catch(() => undefined);
        throw new TypeError(`Exceeded maximum redirects (${MAX_REDIRECTS}) while fetching ${currentUrl.toString()}`);
      }

      void response.body?.cancel().catch(() => undefined);
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        headers.delete("authorization");
        headers.delete("cookie");
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === "POST")
      ) {
        currentMethod = "GET";
        currentBody = null;
        headers.delete("content-length");
        headers.delete("content-type");
      }
      currentUrl = nextUrl;
    }

    throw new TypeError("Redirect loop");
  };
}
