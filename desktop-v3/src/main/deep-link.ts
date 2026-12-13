/**
 * `dev.agentsanywhere.desktop.v3://` deep links -> app-relative workbench routes (spec §2, §4, §6.3):
 *   dev.agentsanywhere.desktop.v3://sessions/<deviceId>/<sessionId>   open a conversation
 *   dev.agentsanywhere.desktop.v3://devices/<deviceId>                open a device
 *   dev.agentsanywhere.desktop.v3://orches[/<conversationId>]         open Orches workbench
 *   dev.agentsanywhere.desktop.v3://claim?code=XXXX-XXXX              device claim page
 *   dev.agentsanywhere.desktop.v3://settings                          open settings
 *   dev.agentsanywhere.desktop.v3://auth/oidc/callback?code=...       OIDC callback
 *   dev.agentsanywhere.desktop.v3://auth/desktop-login?server=...     Web-to-Desktop handoff login
 *   dev.agentsanywhere.desktop.v3://oauth/tokens/callback?code=...    Tokens Anywhere PKCE callback
 */

export const DEEP_LINK_SCHEME = "dev.agentsanywhere.desktop.v3";

const ALLOWED: ReadonlyArray<RegExp> = [
  /^\/$/u,
  /^\/claim$/u,
  /^\/settings$/u,
  /^\/orches$/u,
  /^\/orches\/[^/]+$/u,
  /^\/devices\/[^/]+$/u,
  /^\/sessions\/[^/]+\/[^/]+$/u,
  /^\/auth\/oidc\/callback$/u,
  /^\/auth\/desktop-login$/u,
  /^\/oauth\/tokens\/callback$/u,
];

/** Returns the app-relative route (`path + search + hash`) for a deep link, or `null` if disallowed. */
export function deepLinkRoute(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${DEEP_LINK_SCHEME}:`) return null;
  // `dev.agentsanywhere.desktop.v3://sessions/a/b` parses host="sessions"; `dev.agentsanywhere.desktop.v3:///sessions/a/b` has host="".
  const segments = [url.host, ...url.pathname.split("/")].filter(Boolean);
  if (segments.some((s) => s === "." || s === ".." || s.includes("\\") || s.includes("\0"))) {
    return null;
  }
  const route = `/${segments.join("/")}`;
  if (!ALLOWED.some((re) => re.test(route))) return null;
  return `${route}${url.search}${url.hash}`;
}

export function deepLinkFromArgv(argv: readonly string[]): string | null {
  const arg = argv.find((a) => a.startsWith(`${DEEP_LINK_SCHEME}://`));
  return arg ? deepLinkRoute(arg) : null;
}
