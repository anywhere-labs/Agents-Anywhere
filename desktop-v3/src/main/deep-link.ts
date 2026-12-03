/**
 * `agents-anywhere://` deep links -> app-relative workbench routes (spec §2, §4, §6.3):
 *   agents-anywhere://sessions/<deviceId>/<sessionId>   open a conversation
 *   agents-anywhere://devices/<deviceId>                open a device
 *   agents-anywhere://orches[/<conversationId>]         open Orches workbench
 *   agents-anywhere://claim?code=XXXX-XXXX              device claim page
 *   agents-anywhere://settings                          open settings
 *   agents-anywhere://auth/oidc/callback?code=...       OIDC callback
 *   agents-anywhere://oauth/tokens/callback?code=...    Tokens Anywhere PKCE callback
 */

export const DEEP_LINK_SCHEME = "agents-anywhere";

const ALLOWED: ReadonlyArray<RegExp> = [
  /^\/$/u,
  /^\/claim$/u,
  /^\/settings$/u,
  /^\/orches$/u,
  /^\/orches\/[^/]+$/u,
  /^\/devices\/[^/]+$/u,
  /^\/sessions\/[^/]+\/[^/]+$/u,
  /^\/auth\/oidc\/callback$/u,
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
  // `agents-anywhere://sessions/a/b` parses host="sessions"; `agents-anywhere:///sessions/a/b` has host="".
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
