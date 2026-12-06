/**
 * Pure, Electron-free URL validation and viewport geometry helpers for the Desktop Side Browser.
 */

import type { SideBrowserBounds, SideBrowserViewportPreset } from "../shared/bridge.js";

export const SIDE_BROWSER_PARTITION = "persist:aa-side-browser";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const PORT_SHORTHAND_RE = /^:(\d{1,5})(\/.*)?$/u;
const HOST_PORT_RE = /^(localhost|127\.0\.0\.1|\[::1\]|(?:\d{1,3}\.){3}\d{1,3})(:\d{1,5})?(\/.*)?$/iu;
const DOMAIN_LIKE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?(\/.*)?$/iu;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu;

/**
 * Normalize user-typed input into a safe `http(s)://` URL.
 * Supports `:3000`, `localhost:3000`, `127.0.0.1:8080/docs`, `example.com`, and full `http(s)://...`.
 * Rejects non-HTTP(S) protocols (`file:`, `app:`, `javascript:`, `data:`, etc.).
 */
export function normalizeSideBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("URL must not be empty");
  }
  if (trimmed === "about:blank") return "about:blank";

  let candidate = trimmed;
  const portMatch = PORT_SHORTHAND_RE.exec(trimmed);
  if (portMatch) {
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port: ${portMatch[1]}`);
    }
    candidate = `http://127.0.0.1:${port}${portMatch[2] ?? ""}`;
  } else if (HOST_PORT_RE.test(trimmed)) {
    candidate = `http://${trimmed}`;
  } else if (!SCHEME_RE.test(trimmed)) {
    if (DOMAIN_LIKE_RE.test(trimmed)) {
      candidate = `https://${trimmed}`;
    } else {
      throw new Error("Enter a valid http(s) URL, domain, or :port");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Protocol ${parsed.protocol} is not allowed in the side browser`);
  }
  if (!parsed.hostname) {
    throw new Error(`URL must include a hostname: ${trimmed}`);
  }
  return parsed.toString();
}

export function isAllowedSideBrowserNavigation(raw: string): boolean {
  if (raw === "about:blank") return true;
  try {
    const parsed = new URL(raw);
    return ALLOWED_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export interface IntBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Compute clamped integer `WebContentsView` bounds inside the placeholder rect,
 * applying optional mobile (390x844) or tablet (768x1024) centered viewport presets.
 */
export function computeSideBrowserBounds(
  container: SideBrowserBounds,
  preset: SideBrowserViewportPreset = "responsive",
): IntBounds {
  const x = Math.max(0, Math.round(container.x));
  const y = Math.max(0, Math.round(container.y));
  const width = Math.max(0, Math.round(container.width));
  const height = Math.max(0, Math.round(container.height));

  if (preset === "responsive" || width <= 0 || height <= 0) {
    return { x, y, width, height };
  }

  const targetWidth = preset === "mobile" ? 390 : 768;
  const targetHeight = preset === "mobile" ? 844 : 1024;
  const clampedWidth = Math.min(width, targetWidth);
  const clampedHeight = Math.min(height, targetHeight);
  const offsetX = Math.floor((width - clampedWidth) / 2);
  const offsetY = Math.floor((height - clampedHeight) / 2);

  return {
    x: x + offsetX,
    y: y + offsetY,
    width: clampedWidth,
    height: clampedHeight,
  };
}
