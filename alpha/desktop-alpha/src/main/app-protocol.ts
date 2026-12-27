/**
 * The `app://aa/` protocol: serves the bundled Next.js `web-v3` static export and reverse-proxies
 * control-plane HTTP (`/api/control/*` and `/api/remote?url=...`) so the renderer needs no CORS
 * allowance from the control plane.
 *
 * Key fix over legacy v3 (spec §2): `resolveStaticFile` ALWAYS checks exact real static files
 * BEFORE falling back to Next.js dynamic `_` placeholders so static sibling routes (e.g.
 * `/devices/claim`, `/orches`, `/admin/previews`) are never shadowed by `/devices/_` or `/orches/_`.
 */

import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";

export const APP_SCHEME = "app";
export const APP_HOST = "aa";
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

export function isAppUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === `${APP_SCHEME}:` && url.host === APP_HOST;
  } catch {
    return false;
  }
}

/**
 * Permission gate for the main Electron session (`app://aa/`).
 * Clipboard reads are strictly scoped to the trusted bundled app origin so untrusted frames
 * or blob previews can never read the system clipboard.
 */
export function isAllowedAppSessionPermission(permission: string, requestingUrl: string): boolean {
  if (permission === "clipboard-read") {
    return isAppUrl(requestingUrl);
  }
  return (
    permission === "clipboard-sanitized-write" ||
    permission === "notifications" ||
    permission === "fullscreen"
  );
}

/** Dynamic Next.js static-export route prefixes and how many leading param segments each has. */
const DYNAMIC_ROUTES: ReadonlyArray<{ prefix: string; ids: number }> = [
  { prefix: "devices", ids: 1 },
  { prefix: "sessions", ids: 2 },
  { prefix: "orches", ids: 1 },
  { prefix: "groups", ids: 1 },
];
const PLACEHOLDER = "_";
const PAYLOAD_EXT = /\.(txt|html)$/u;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".txt": "text/x-component",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".map": "application/json",
};

export function contentTypeFor(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

function decodeSegments(pathname: string): string[] | null {
  const segments = pathname
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  if (segments.some((s) => s === ".." || s === "." || s.includes("\\") || s.includes("\0") || s.includes("/"))) {
    return null;
  }
  return segments;
}

/**
 * Maps concrete dynamic route segments to Next.js static-export `_` placeholders:
 *   `/sessions/dev_1/ses_2.txt` -> `["sessions", "_", "_.txt"]`
 *   `/devices/dev_1`            -> `["devices", "_"]`
 *   `/orches/conv_1`            -> `["orches", "_"]`
 *   `/groups/rm_1`              -> `["groups", "_"]`
 */
export function mapDynamicSegments(pathname: string): string[] {
  const decoded = decodeSegments(pathname);
  if (!decoded) return [];
  const segments = [...decoded];
  const route = DYNAMIC_ROUTES.find((r) => r.prefix === segments[0]);
  if (!route || segments.length < 1 + route.ids) return segments;
  for (let i = 1; i <= route.ids; i += 1) {
    const segment = segments[i]!;
    const isLast = i === segments.length - 1;
    const ext = isLast ? (PAYLOAD_EXT.exec(segment)?.[0] ?? "") : "";
    segments[i] = `${PLACEHOLDER}${ext}`;
  }
  return segments;
}

export interface StaticHit {
  file: string;
  status: 200 | 404;
}

function isFile(file: string): boolean {
  try {
    return existsSync(file) && statSync(file).isFile();
  } catch {
    return false;
  }
}

function matchCandidates(base: string, segments: readonly string[]): string | null {
  const rel = segments.join("/");
  const candidates =
    rel === ""
      ? ["index.html"]
      : path.extname(rel)
        ? [rel]
        : [`${rel}.html`, `${rel}/index.html`];
  for (const candidate of candidates) {
    const full = path.resolve(base, candidate);
    if (full !== base && !full.startsWith(base + path.sep)) return null;
    if (isFile(full)) return full;
  }
  return null;
}

/**
 * Resolves a request pathname inside `root` (the static export):
 *   1. Exact static file match FIRST (real files always beat dynamic `_` placeholders).
 *   2. Dynamic `_` placeholder fallback for Next.js static export routes.
 *   3. `404.html` with status 404, or `null`.
 */
export function resolveStaticFile(root: string, pathname: string): StaticHit | null {
  const exact = decodeSegments(pathname);
  if (!exact) return null;
  const base = path.resolve(root);

  const exactHit = matchCandidates(base, exact);
  if (exactHit) return { file: exactHit, status: 200 };

  const dynamic = mapDynamicSegments(pathname);
  const dynamicChanged =
    dynamic.length !== exact.length || dynamic.some((seg, idx) => seg !== exact[idx]);
  if (dynamicChanged) {
    const dynamicHit = matchCandidates(base, dynamic);
    if (dynamicHit) return { file: dynamicHit, status: 200 };
  }

  const notFound = path.join(base, "404.html");
  return isFile(notFound) ? { file: notFound, status: 404 } : null;
}

// Note: `'unsafe-eval'` is required on the trusted `app://aa/` origin because `meshcall@0.5.0`'s
// `Ajv2020` compiles JSON Schema validators (`new Function(...)`) for wire frames and generated RPC clients.
// `frame-src 'self' app: blob:` enables inline `application/pdf` Blob iframes in FilePreview & DrivePreview,
// while untrusted `.html` previews run inside `sandbox` `srcdoc` iframes without `allow-same-origin` (opaque `null` origin).
export const APP_CSP = [
  "default-src 'self' app:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' app:",
  "style-src 'self' 'unsafe-inline' app:",
  "img-src 'self' app: data: blob: https: http:",
  "media-src 'self' app: data: blob:",
  "font-src 'self' app: data:",
  "connect-src 'self' app: ws: wss: https: http:",
  "worker-src 'self' app: blob:",
  "frame-src 'self' app: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function isLoopbackOrLinkLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "::1" ||
    lower === "0.0.0.0" ||
    lower.startsWith("127.") ||
    lower.startsWith("169.254.") ||
    lower.startsWith("fe80:")
  );
}

export async function serveStatic(
  root: string,
  pathname: string,
  fallbackHtml?: string,
): Promise<Response> {
  const hit = resolveStaticFile(root, pathname);
  if (!hit) {
    if (fallbackHtml && (pathname === "/" || pathname === "" || pathname === "/index.html")) {
      return new Response(fallbackHtml, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": APP_CSP,
          "x-content-type-options": "nosniff",
          "cache-control": "no-cache",
        },
      });
    }
    return new Response("Not found", { status: 404 });
  }
  const body = await readFile(hit.file);
  const contentType = contentTypeFor(hit.file);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    ...(contentType.startsWith("text/html") ? { "content-security-policy": APP_CSP } : {}),
    "cache-control": hit.file.includes(`${path.sep}_next${path.sep}static${path.sep}`)
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  };
  return new Response(body, { status: hit.status, headers });
}

// ── Control-plane reverse proxy ──────────────────────────────────────────────────────────────────────────────────

const HOP_HEADERS = new Set([
  "host",
  "origin",
  "referer",
  "cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

const STRIP_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "set-cookie",
]);

export interface ControlProxyOptions {
  isAllowedRemoteOrigin?: (origin: string, parsed: URL) => boolean;
}

/**
 * Maps `/api/control/*` and `/api/remote?url=...` to their upstream http(s) URL, or returns `null`
 * for non-proxy app paths. When `isAllowedRemoteOrigin` is provided, `/api/remote` strictly enforces
 * the allowlist to prevent SSRF / localhost CSRF.
 */
export function controlProxyTarget(
  url: URL,
  controlUrl: string,
  options?: ControlProxyOptions,
): string | null {
  if (url.pathname === "/api/control" || url.pathname.startsWith("/api/control/")) {
    const base = controlUrl.trim().replace(/\/+$/u, "");
    if (!/^https?:\/\//u.test(base)) {
      throw new Error("the control server URL is not set");
    }
    return `${base}${url.pathname.slice("/api/control".length)}${url.search}`;
  }
  if (url.pathname === "/api/remote") {
    const target = url.searchParams.get("url") ?? "";
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new Error("invalid proxy target");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("invalid proxy target");
    }
    if (options?.isAllowedRemoteOrigin && !options.isAllowedRemoteOrigin(parsed.origin, parsed)) {
      throw new Error("remote proxy origin is not allowed");
    }
    return parsed.toString();
  }
  return null;
}

export type FetchLike = (input: string, init: RequestInit & { duplex?: "half" }) => Promise<Response>;

export interface ProxyRequestOptions {
  /** Max time to wait for upstream response headers before returning 504 (default: 30s; 0 disables). */
  headersTimeoutMs?: number;
}

const DEFAULT_PROXY_HEADERS_TIMEOUT_MS = 30_000;

export async function proxyRequest(
  request: Request,
  target: string,
  fetchImpl: FetchLike,
  options?: ProxyRequestOptions,
): Promise<Response> {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!HOP_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  });
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  const upstreamAbort = new AbortController();
  const onRequestAbort = () => upstreamAbort.abort();
  if (request.signal.aborted) {
    upstreamAbort.abort();
  } else {
    request.signal.addEventListener("abort", onRequestAbort, { once: true });
  }
  const headersTimeoutMs = options?.headersTimeoutMs ?? DEFAULT_PROXY_HEADERS_TIMEOUT_MS;
  let timedOut = false;
  let headersTimer: NodeJS.Timeout | null = null;
  if (headersTimeoutMs > 0) {
    headersTimer = setTimeout(() => {
      timedOut = true;
      upstreamAbort.abort();
    }, headersTimeoutMs);
  }
  let upstream: Response;
  try {
    upstream = await fetchImpl(target, {
      method: request.method,
      headers,
      signal: upstreamAbort.signal,
      ...(hasBody ? { body: request.body, duplex: "half" as const } : {}),
      redirect: "manual",
    });
  } catch (error) {
    request.signal.removeEventListener("abort", onRequestAbort);
    if (timedOut) {
      return new Response(
        JSON.stringify({
          code: "control_timeout",
          detail: `Control server timed out after ${headersTimeoutMs}ms`,
        }),
        { status: 504, headers: { "content-type": "application/json" } },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({ code: "control_unreachable", detail: `Cannot reach the control server: ${message}` }),
      { status: 502, headers: { "content-type": "application/json" } },
    );
  } finally {
    if (headersTimer) {
      clearTimeout(headersTimer);
      headersTimer = null;
    }
  }
  const out = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) out.set(key, value);
  });
  const nullBody = [101, 204, 205, 304].includes(upstream.status);
  if (nullBody || !upstream.body) {
    request.signal.removeEventListener("abort", onRequestAbort);
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: out,
    });
  }
  // Wrap the upstream body stream so renderer aborts or stream cancellations immediately abort the
  // upstream fetch (preventing leaked SSE connections such as `/assistant/events` in the main process).
  const reader = upstream.body.getReader();
  const wrappedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          request.signal.removeEventListener("abort", onRequestAbort);
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        request.signal.removeEventListener("abort", onRequestAbort);
        if (upstreamAbort.signal.aborted) {
          try {
            controller.close();
          } catch {
            // already closed
          }
          return;
        }
        controller.error(error);
      }
    },
    async cancel(reason) {
      request.signal.removeEventListener("abort", onRequestAbort);
      upstreamAbort.abort();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(wrappedBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  });
}
