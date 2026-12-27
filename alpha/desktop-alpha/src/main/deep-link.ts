/**
 * `dev.agentsanywhere.desktop.v3://` deep links -> app-relative workbench routes (spec §2, §4, §6.3):
 *   dev.agentsanywhere.desktop.v3://sessions/<deviceId>/<sessionId>   open a conversation
 *   dev.agentsanywhere.desktop.v3://devices/<deviceId>                open a device
 *   dev.agentsanywhere.desktop.v3://orches[/<conversationId>]         open Orches workbench
 *   dev.agentsanywhere.desktop.v3://groups/<roomId>                   open a group chat
 *   dev.agentsanywhere.desktop.v3://groups/accept?token=...           accept a group invite
 *   dev.agentsanywhere.desktop.v3://claim?code=XXXX-XXXX              device claim page
 *   dev.agentsanywhere.desktop.v3://settings                          open settings
 *   dev.agentsanywhere.desktop.v3://auth/oidc/callback?code=...       OIDC callback
 *   dev.agentsanywhere.desktop.v3://auth/desktop-login?server=...     Web-to-Desktop handoff login
 *   dev.agentsanywhere.desktop.v3://oauth/tokens/callback?code=...    Tokens Anywhere PKCE callback
 */

import { getDesktopChannelProfile } from "./channel.js";

export const DEEP_LINK_SCHEME = getDesktopChannelProfile().deepLinkScheme;

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/u;

const ALLOWED: ReadonlyArray<RegExp> = [
  /^\/$/u,
  /^\/claim$/u,
  /^\/new$/u,
  /^\/drive$/u,
  /^\/settings$/u,
  /^\/help$/u,
  /^\/help\/[a-z0-9][a-z0-9-]{0,63}(?:\/[a-z0-9][a-z0-9-]{0,63})?$/u,
  /^\/orches$/u,
  /^\/orches\/[^/]+$/u,
  /^\/groups\/[^/]+$/u,
  /^\/devices\/[^/]+$/u,
  /^\/sessions\/[^/]+\/[^/]+$/u,
  /^\/auth\/oidc\/callback$/u,
  /^\/auth\/desktop-login$/u,
  /^\/oauth\/tokens\/callback$/u,
];

const RAW_QUERY_PRESERVED_ROUTES = new Set([
  "/claim",
  "/groups/accept",
  "/auth/oidc/callback",
  "/auth/desktop-login",
  "/oauth/tokens/callback",
]);

function normalizeStrictNavSearch(rawSearch: string): string | null {
  if (!rawSearch) return "";
  const body = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (!body) return "";
  const out: string[] = [];
  for (const part of body.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey);
      val = decodeURIComponent(rawVal);
    } catch {
      return null;
    }
    if (CONTROL_CHAR_RE.test(key) || CONTROL_CHAR_RE.test(val)) return null;
    out.push(`${encodeURIComponent(key)}=${encodeURIComponent(val)}`);
  }
  return out.length > 0 ? `?${out.join("&")}` : "";
}

/** Returns the app-relative route (`path + search + hash`) for a deep link, or `null` if disallowed. */
export function deepLinkRoute(raw: string, scheme: string = DEEP_LINK_SCHEME): string | null {
  if (!raw || CONTROL_CHAR_RE.test(raw)) return null;
  const prefix = `${scheme.toLowerCase()}://`;
  if (!raw.toLowerCase().startsWith(prefix)) return null;

  // Inspect raw path/query/hash BEFORE `new URL()` so dot-segments and encoded traversal (`%2e%2e`)
  // cannot be silently normalized away prior to allowlist checks.
  const rest = raw.slice(prefix.length);
  const hashIdx = rest.indexOf("#");
  const beforeHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const rawHash = hashIdx >= 0 ? rest.slice(hashIdx) : "";
  const queryIdx = beforeHash.indexOf("?");
  const rawPath = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const rawSearch = queryIdx >= 0 ? beforeHash.slice(queryIdx) : "";

  if (rawPath.includes("\\")) return null;
  // Support both `scheme://sessions/a/b` and `scheme:///sessions/a/b`, rejecting empty segments/traversal.
  const rawSegments = rawPath.replace(/^\/+/u, "").split("/").filter(Boolean);
  for (const seg of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      return null;
    }
  }

  const route = rawSegments.length > 0 ? `/${rawSegments.join("/")}` : "/";
  if (!ALLOWED.some((re) => re.test(route))) return null;

  if (RAW_QUERY_PRESERVED_ROUTES.has(route)) {
    return `${route}${rawSearch}${rawHash}`;
  }

  const normalizedSearch = normalizeStrictNavSearch(rawSearch);
  if (normalizedSearch === null) return null;
  return `${route}${normalizedSearch}${rawHash}`;
}

export function deepLinkFromArgv(
  argv: readonly string[],
  scheme: string = DEEP_LINK_SCHEME,
): string | null {
  const prefix = `${scheme.toLowerCase()}://`;
  const arg = argv.find((a) => a.toLowerCase().startsWith(prefix));
  return arg ? deepLinkRoute(arg, scheme) : null;
}
