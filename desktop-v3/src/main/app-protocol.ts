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

/** Dynamic Next.js static-export route prefixes and how many leading param segments each has. */
const DYNAMIC_ROUTES: ReadonlyArray<{ prefix: string; ids: number }> = [
  { prefix: "devices", ids: 1 },
  { prefix: "sessions", ids: 2 },
  { prefix: "orches", ids: 1 },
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
          "x-content-type-options": "nosniff",
          "cache-control": "no-cache",
        },
      });
    }
    return new Response("Not found", { status: 404 });
  }
  const body = await readFile(hit.file);
  const headers: Record<string, string> = {
    "content-type": contentTypeFor(hit.file),
    "x-content-type-options": "nosniff",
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

/**
 * Maps `/api/control/*` and `/api/remote?url=...` to their upstream http(s) URL, or returns `null`
 * for non-proxy app paths.
 */
export function controlProxyTarget(url: URL, controlUrl: string): string | null {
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
    return parsed.toString();
  }
  return null;
}

export type FetchLike = (input: string, init: RequestInit & { duplex?: "half" }) => Promise<Response>;

export async function proxyRequest(
  request: Request,
  target: string,
  fetchImpl: FetchLike,
): Promise<Response> {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!HOP_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  });
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  let upstream: Response;
  try {
    upstream = await fetchImpl(target, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: "half" as const } : {}),
      redirect: "manual",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({ code: "control_unreachable", detail: `Cannot reach the control server: ${message}` }),
      { status: 502, headers: { "content-type": "application/json" } },
    );
  }
  const out = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) out.set(key, value);
  });
  const nullBody = [101, 204, 205, 304].includes(upstream.status);
  return new Response(nullBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  });
}
