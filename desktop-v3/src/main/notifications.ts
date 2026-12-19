/**
 * Pure sanitization, bounded `eventId`/`tag` deduplication & replacement tracking, and window-focus
 * helpers for renderer-initiated native Desktop notifications and Dock/taskbar badges.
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
const MAX_TAG_LEN = 160;
const MAX_EVENT_ID_LEN = 160;
const MAX_BADGE_COUNT = 999;
const MAX_ICON_DATA_URL_LEN = 96_000;
const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/gu;

export const DESKTOP_NOTIFICATION_EVENT_DEDUP_TTL_MS = 10 * 60_000;
export const DESKTOP_NOTIFICATION_EVENT_DEDUP_MAX_ENTRIES = 500;

export function sanitizeNotificationIconDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ICON_DATA_URL_LEN) return undefined;
  if (!PNG_DATA_URL_RE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeNotificationToken(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim().slice(0, maxLen);
  return cleaned || undefined;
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

export interface FocusableWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  isMinimized?(): boolean;
}

export interface FocusableSideBrowserLike {
  hasFocusedView?(): boolean;
}

/**
 * True when the Desktop main window is visible and actively focused in the foreground,
 * including when keyboard focus rests inside an embedded `sideBrowser` `WebContentsView`.
 */
export function isDesktopWindowFocused(
  win: FocusableWindowLike | null | undefined,
  sideBrowser?: FocusableSideBrowserLike | null,
): boolean {
  if (!win || win.isDestroyed()) return false;
  if (!win.isVisible()) return false;
  if (typeof win.isMinimized === "function" && win.isMinimized()) return false;
  if (win.isFocused()) return true;
  return Boolean(sideBrowser?.hasFocusedView?.());
}

export interface TrackableNotification {
  on(event: "click" | "close" | "failed", listener: () => void): unknown;
  close?(): void;
}

export interface ActiveNotificationTrackerOptions {
  maxSize?: number;
  eventDedupTtlMs?: number;
  maxEventDedupEntries?: number;
}

/** Extract canonical dedup `eventId` from `payload.eventId` or an `aa-ev-<id>` tag. */
export function resolveNotificationDedupEventId(
  payload: Pick<DesktopNotificationPayload, "eventId" | "tag">,
): string | undefined {
  const explicit = sanitizeNotificationToken(payload.eventId, MAX_EVENT_ID_LEN);
  if (explicit) return explicit;
  const tag = sanitizeNotificationToken(payload.tag, MAX_TAG_LEN);
  if (tag && tag.startsWith("aa-ev-")) {
    const derived = tag.slice("aa-ev-".length).trim();
    if (derived) return derived;
  }
  return undefined;
}

/**
 * Strongly retains active Electron `Notification` instances until they are clicked, closed, or fail,
 * enforces bounded `eventId` deduplication across retries, and replaces active notifications sharing
 * the same `tag`.
 *
 * Without a strong module-level reference, V8 garbage collection can reclaim a shown `Notification`
 * wrapper while it is still visible in macOS Notification Center or Windows Action Center, causing
 * Electron to drop its `"click"` handler so clicking the notification only raises the window without
 * navigating to the target conversation.
 */
export class ActiveNotificationTracker<T extends TrackableNotification> {
  readonly #active = new Set<T>();
  readonly #byTag = new Map<string, T>();
  readonly #tagByNote = new Map<T, string>();
  readonly #seenEventIds = new Map<string, number>();
  readonly #maxSize: number;
  readonly #eventDedupTtlMs: number;
  readonly #maxEventDedupEntries: number;

  constructor(maxSizeOrOpts: number | ActiveNotificationTrackerOptions = 64) {
    if (typeof maxSizeOrOpts === "number") {
      this.#maxSize = Math.max(1, Math.floor(maxSizeOrOpts));
      this.#eventDedupTtlMs = DESKTOP_NOTIFICATION_EVENT_DEDUP_TTL_MS;
      this.#maxEventDedupEntries = DESKTOP_NOTIFICATION_EVENT_DEDUP_MAX_ENTRIES;
    } else {
      this.#maxSize = Math.max(1, Math.floor(maxSizeOrOpts.maxSize ?? 64));
      this.#eventDedupTtlMs = Math.max(
        0,
        Math.floor(maxSizeOrOpts.eventDedupTtlMs ?? DESKTOP_NOTIFICATION_EVENT_DEDUP_TTL_MS),
      );
      this.#maxEventDedupEntries = Math.max(
        1,
        Math.floor(maxSizeOrOpts.maxEventDedupEntries ?? DESKTOP_NOTIFICATION_EVENT_DEDUP_MAX_ENTRIES),
      );
    }
  }

  get size(): number {
    return this.#active.size;
  }

  has(note: T): boolean {
    return this.#active.has(note);
  }

  /**
   * Claim a notification payload's `eventId` (or `aa-ev-*` tag) within the bounded TTL window.
   * Returns `false` if the same `eventId` was already displayed recently (suppressing duplicates).
   */
  claimPayload(
    payload: Pick<DesktopNotificationPayload, "eventId" | "tag">,
    nowMs: number = Date.now(),
  ): boolean {
    const eventId = resolveNotificationDedupEventId(payload);
    if (!eventId || this.#eventDedupTtlMs <= 0) return true;
    const prev = this.#seenEventIds.get(eventId);
    if (prev !== undefined && nowMs - prev < this.#eventDedupTtlMs) {
      return false;
    }
    this.#seenEventIds.delete(eventId);
    this.#seenEventIds.set(eventId, nowMs);
    if (this.#seenEventIds.size > this.#maxEventDedupEntries) {
      for (const [k, ts] of this.#seenEventIds) {
        if (nowMs - ts >= this.#eventDedupTtlMs) {
          this.#seenEventIds.delete(k);
        }
      }
      while (this.#seenEventIds.size > this.#maxEventDedupEntries) {
        const oldest = this.#seenEventIds.keys().next().value;
        if (oldest === undefined) break;
        this.#seenEventIds.delete(oldest);
      }
    }
    return true;
  }

  #release(note: T): void {
    this.#active.delete(note);
    const tag = this.#tagByNote.get(note);
    if (tag !== undefined) {
      this.#tagByNote.delete(note);
      if (this.#byTag.get(tag) === note) {
        this.#byTag.delete(tag);
      }
    }
  }

  track(note: T, onClick?: () => void, opts?: { tag?: string }): T {
    const cleanTag = sanitizeNotificationToken(opts?.tag, MAX_TAG_LEN);
    if (cleanTag) {
      const existing = this.#byTag.get(cleanTag);
      if (existing && existing !== note) {
        this.#release(existing);
        try {
          existing.close?.();
        } catch {
          // Ignore platform close failures on already-dismissed OS notifications.
        }
      }
      this.#byTag.set(cleanTag, note);
      this.#tagByNote.set(note, cleanTag);
    }

    this.#active.add(note);
    while (this.#active.size > this.#maxSize) {
      const oldest = this.#active.values().next().value;
      if (oldest === undefined) break;
      this.#release(oldest);
    }
    const release = () => {
      this.#release(note);
    };
    note.on("click", () => {
      release();
      onClick?.();
    });
    note.on("close", release);
    note.on("failed", release);
    return note;
  }

  clear(): void {
    this.#active.clear();
    this.#byTag.clear();
    this.#tagByNote.clear();
    this.#seenEventIds.clear();
  }
}

export function sanitizeNotificationPayload(raw: unknown): DesktopNotificationPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const title = typeof rec.title === "string" ? rec.title.trim().slice(0, MAX_TITLE_LEN) : "";
  if (!title) return null;
  const body = typeof rec.body === "string" ? rec.body.trim().slice(0, MAX_BODY_LEN) : "";
  const route = sanitizeNotificationRoute(rec.route);
  const iconDataUrl = sanitizeNotificationIconDataUrl(rec.iconDataUrl);
  const tag = sanitizeNotificationToken(rec.tag, MAX_TAG_LEN);
  const eventId = sanitizeNotificationToken(rec.eventId, MAX_EVENT_ID_LEN);
  return {
    title,
    ...(body ? { body } : {}),
    ...(route ? { route } : {}),
    ...(iconDataUrl ? { iconDataUrl } : {}),
    ...(tag ? { tag } : {}),
    ...(eventId ? { eventId } : {}),
    silent: rec.silent === true,
    urgent: rec.urgent === true,
  };
}
