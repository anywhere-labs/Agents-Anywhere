/**
 * Pure sanitization helpers for renderer-initiated native Desktop notifications and Dock/taskbar badges.
 */

import type { DesktopNotificationPayload } from "../shared/bridge.js";

const ALLOWED_NOTIFICATION_ROUTES: ReadonlyArray<RegExp> = [
  /^\/$/u,
  /^\/settings$/u,
  /^\/orches$/u,
  /^\/orches\/[^/]+$/u,
  /^\/devices\/[^/]+$/u,
  /^\/sessions\/[^/]+\/[^/]+$/u,
];

const MAX_TITLE_LEN = 160;
const MAX_BODY_LEN = 500;
const MAX_BADGE_COUNT = 999;
const MAX_ICON_DATA_URL_LEN = 96_000;
const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u;

export function sanitizeNotificationIconDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ICON_DATA_URL_LEN) return undefined;
  if (!PNG_DATA_URL_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Validate an app-relative route handed to `showWindow(route)` from a notification click. */
export function sanitizeNotificationRoute(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) return undefined;
  if (trimmed.includes("\\") || trimmed.includes("\0")) return undefined;
  const rawPath = trimmed.split(/[?#]/u, 1)[0] ?? "";
  if (rawPath.split("/").some((seg) => seg === "." || seg === "..")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://aa.local");
  } catch {
    return undefined;
  }
  if (parsed.origin !== "https://aa.local") return undefined;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) return undefined;
  if (!ALLOWED_NOTIFICATION_ROUTES.some((re) => re.test(parsed.pathname))) return undefined;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function sanitizeNotificationCount(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(MAX_BADGE_COUNT, Math.floor(raw)));
}

export function formatDockBadge(count: number): string {
  const safe = sanitizeNotificationCount(count);
  if (safe <= 0) return "";
  return safe > 99 ? "99+" : String(safe);
}

export function sanitizeNotificationPayload(raw: unknown): DesktopNotificationPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const title = typeof rec.title === "string" ? rec.title.trim().slice(0, MAX_TITLE_LEN) : "";
  if (!title) return null;
  const body = typeof rec.body === "string" ? rec.body.trim().slice(0, MAX_BODY_LEN) : "";
  const route = sanitizeNotificationRoute(rec.route);
  const iconDataUrl = sanitizeNotificationIconDataUrl(rec.iconDataUrl);
  return {
    title,
    ...(body ? { body } : {}),
    ...(route ? { route } : {}),
    ...(iconDataUrl ? { iconDataUrl } : {}),
    silent: rec.silent === true,
    urgent: rec.urgent === true,
  };
}
