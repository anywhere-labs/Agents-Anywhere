/**
 * Desktop (Electron) Agents Anywhere service proxy helper.
 *
 * Applies the user's Agents Anywhere service proxy (`system` | `direct` | `custom`) to
 * Electron's network sessions (`defaultSession`, `electron-updater`, and side browser)
 * while ALWAYS bypassing loopback (`<local>;localhost;127.0.0.1;::1`) so LocalRouter
 * WebSockets and Local MCP remain direct.
 *
 * Never mutates `process.env.HTTP_PROXY`, keeping Agent subprocesses completely isolated.
 */

import type { DesktopProxyMode, DesktopSettings } from "../shared/bridge.js";

const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:", "socks:"]);
const MANDATORY_LOOPBACK_BYPASS = ["<local>", "localhost", "127.0.0.1", "::1"] as const;

export interface DesktopProxyAuth {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface ElectronProxyConfigLike {
  mode: "direct" | "system" | "fixed_servers";
  proxyRules?: string;
  proxyBypassRules?: string;
}

export interface DesktopProxyPlan {
  mode: DesktopProxyMode;
  url: string | null;
  noProxy: string | null;
  electronConfig: ElectronProxyConfigLike;
  proxyAuth: DesktopProxyAuth | null;
}

export interface ElectronProxySessionLike {
  setProxy(config: ElectronProxyConfigLike): Promise<void>;
}

export function normalizeDesktopProxyMode(
  raw: unknown,
  fallback: DesktopProxyMode = "system",
): DesktopProxyMode {
  if (raw === "system" || raw === "direct" || raw === "custom") return raw;
  return fallback;
}

export function normalizeDesktopNoProxy(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const parts = raw
    .split(/[,;\s]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return [...new Set(parts)].join(",");
}

export function validateDesktopProxyUrl(raw: string): string {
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
  const host =
    parsed.hostname.includes(":") && !parsed.hostname.startsWith("[")
      ? `[${parsed.hostname}]`
      : parsed.hostname;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${protocol}//${auth}${host}${port}`;
}

export function normalizeDesktopProxyUrlSoft(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return validateDesktopProxyUrl(trimmed);
  } catch {
    return null;
  }
}

function defaultPortForProxyProtocol(protocol: string): number {
  if (protocol === "https:") return 443;
  if (protocol === "socks5:" || protocol === "socks5h:" || protocol === "socks:") return 1080;
  return 80;
}

function buildElectronBypassRules(noProxy: string | null): string {
  const rules: string[] = [...MANDATORY_LOOPBACK_BYPASS];
  if (noProxy) {
    for (const part of noProxy.split(/[,;\s]+/u)) {
      const trimmed = part.trim();
      if (trimmed && !rules.includes(trimmed)) {
        rules.push(trimmed);
      }
    }
  }
  return rules.join(";");
}

export function buildElectronProxyPlan(
  settings: Pick<DesktopSettings, "serviceProxyMode" | "serviceProxyUrl" | "serviceProxyNoProxy">,
  options?: { strict?: boolean },
): DesktopProxyPlan {
  const mode = normalizeDesktopProxyMode(settings.serviceProxyMode, "system");
  const noProxy = normalizeDesktopNoProxy(settings.serviceProxyNoProxy);
  const rawUrl = typeof settings.serviceProxyUrl === "string" ? settings.serviceProxyUrl.trim() : "";

  if (mode === "direct") {
    const preservedUrl = rawUrl
      ? options?.strict
        ? validateDesktopProxyUrl(rawUrl)
        : normalizeDesktopProxyUrlSoft(rawUrl)
      : null;
    return {
      mode: "direct",
      url: preservedUrl,
      noProxy,
      electronConfig: { mode: "direct" },
      proxyAuth: null,
    };
  }

  if (mode === "custom") {
    let validUrl: string | null = null;
    if (options?.strict) {
      validUrl = validateDesktopProxyUrl(rawUrl);
    } else {
      validUrl = normalizeDesktopProxyUrlSoft(rawUrl);
    }
    if (!validUrl) {
      return {
        mode: "system",
        url: null,
        noProxy,
        electronConfig: { mode: "system" },
        proxyAuth: null,
      };
    }

    const parsed = new URL(validUrl);
    const scheme = parsed.protocol === "socks5h:" || parsed.protocol === "socks:" ? "socks5" : parsed.protocol.slice(0, -1);
    const rawHost = parsed.hostname.replace(/^\[|\]$/gu, "");
    const hostFormatted = rawHost.includes(":") ? `[${rawHost}]` : rawHost;
    const port = parsed.port ? Number(parsed.port) : defaultPortForProxyProtocol(parsed.protocol);
    const proxyRules = `${scheme}://${hostFormatted}:${port}`;
    const proxyAuth: DesktopProxyAuth | null =
      parsed.username || parsed.password
        ? {
            host: rawHost.toLowerCase(),
            port,
            username: decodeURIComponent(parsed.username),
            password: decodeURIComponent(parsed.password),
          }
        : null;

    return {
      mode: "custom",
      url: validUrl,
      noProxy,
      electronConfig: {
        mode: "fixed_servers",
        proxyRules,
        proxyBypassRules: buildElectronBypassRules(noProxy),
      },
      proxyAuth,
    };
  }

  const preservedUrl = rawUrl
    ? options?.strict
      ? validateDesktopProxyUrl(rawUrl)
      : normalizeDesktopProxyUrlSoft(rawUrl)
    : null;
  return {
    mode: "system",
    url: preservedUrl,
    noProxy,
    electronConfig: { mode: "system" },
    proxyAuth: null,
  };
}

export function matchesDesktopProxyAuth(
  auth: DesktopProxyAuth | null,
  authInfo: { isProxy?: boolean; host?: string; port?: number },
): DesktopProxyAuth | null {
  if (!auth || !authInfo.isProxy) return null;
  const infoHost = (authInfo.host ?? "").trim().toLowerCase().replace(/^\[|\]$/gu, "");
  if (!infoHost || infoHost !== auth.host) return null;
  if (typeof authInfo.port === "number" && authInfo.port > 0 && authInfo.port !== auth.port) {
    return null;
  }
  return auth;
}

export async function applyDesktopServiceProxy(
  settings: Pick<DesktopSettings, "serviceProxyMode" | "serviceProxyUrl" | "serviceProxyNoProxy">,
  sessions: readonly ElectronProxySessionLike[],
): Promise<DesktopProxyPlan> {
  const plan = buildElectronProxyPlan(settings, { strict: false });
  await Promise.all(sessions.map((ses) => ses.setProxy(plan.electronConfig)));
  return plan;
}
