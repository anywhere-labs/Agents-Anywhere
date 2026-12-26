/**
 * `DesktopProtocolPlugin`: Cordis v4 plugin installing the `app://aa/` static & control-plane
 * reverse-proxy protocol, scoped MeshCall WebSocket `Origin` header stripping, and session
 * permission gate. Automatically unhandles `app://` on Fiber dispose.
 */

import { app, net, protocol, session } from "electron";

import type { Context } from "cordis";

import {
  APP_HOST,
  APP_SCHEME,
  controlProxyTarget,
  isAllowedAppSessionPermission,
  proxyRequest,
  serveStatic,
} from "../app-protocol.js";
import { fallbackPageHtml } from "../fallback-page.js";
import { resolveWebRoot } from "../paths.js";

export interface DesktopProtocolPluginConfig {
  readonly appName: string;
}

export function DesktopProtocolPlugin(ctx: Context, config: DesktopProtocolPluginConfig): void {
  const networkPolicy = ctx.networkPolicy;
  const connector = ctx.connector;

  const webRoot = resolveWebRoot(app.getAppPath());
  const fallbackHtml = fallbackPageHtml(config.appName);

  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== APP_HOST) return new Response("Not found", { status: 404 });

    const statusServerUrl = connector.supervisor.getState().status?.server_url;
    let target: string | null;
    try {
      target = controlProxyTarget(url, networkPolicy.effectiveControlUrl(statusServerUrl), {
        isAllowedRemoteOrigin: (origin, parsed) =>
          networkPolicy.isAllowedRemoteOrigin(origin, parsed, statusServerUrl),
      });
    } catch (error) {
      const msg = (error as Error).message;
      const status = msg.includes("not allowed") ? 403 : 400;
      return new Response(
        JSON.stringify({ code: status === 403 ? "proxy_origin_forbidden" : "bad_proxy", detail: msg }),
        { status, headers: { "content-type": "application/json" } },
      );
    }
    if (target) {
      return proxyRequest(request, target, (input, init) => net.fetch(input, init as RequestInit));
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405 });
    }
    return serveStatic(webRoot, url.pathname, fallbackHtml);
  });

  // Scope WebSocket Origin stripping STRICTLY to known MeshCall Router endpoints (never arbitrary `*://*`).
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["ws://*/*", "wss://*/*"] },
    (details, callback) => {
      const localRouterUrl = connector.supervisor.getState().localConnection?.routerUrl;
      if (!networkPolicy.isAllowedMeshWsUrl(details.url, localRouterUrl)) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      const headers = { ...details.requestHeaders };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "origin") delete headers[key];
      }
      callback({ requestHeaders: headers });
    },
  );

  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const requestingUrl = details?.requestingUrl || wc.getURL();
    callback(isAllowedAppSessionPermission(permission, requestingUrl));
  });

  ctx.effect(() => {
    return () => {
      try {
        protocol.unhandle(APP_SCHEME);
      } catch {
        // Ignore if app already shutting down
      }
    };
  }, "desktopProtocol.handle");
}
DesktopProtocolPlugin.inject = ["desktopSettings", "networkPolicy", "connector"] as const;
