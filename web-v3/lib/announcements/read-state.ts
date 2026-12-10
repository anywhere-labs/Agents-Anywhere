// Per-server read state for service announcements (aligned with AA v2 `features/announcements/read-state.ts`).
// Keyed by normalized server URL so Desktop/Web multi-server users track each control plane independently.

import type { PublicAnnouncement } from "@/lib/api/control-http"
import { normalizeServerUrl } from "@/lib/api/control-http"

export const ANNOUNCEMENT_READ_KEY_PREFIX = "aa.v3.announcement.read:"
export const ANNOUNCEMENT_READ_EVENT = "aa-v3-announcement-read"

const memoryReadAt = new Map<string, string>()

export function announcementReadKey(serverUrl: string): string {
  return `${ANNOUNCEMENT_READ_KEY_PREFIX}${normalizeServerUrl(serverUrl)}`
}

/** Public / admin / OAuth routes where the announcement modal must stay out of the way. */
export function announcementPathEnabled(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  if (
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/terms" ||
    pathname.startsWith("/terms/") ||
    pathname === "/privacy" ||
    pathname.startsWith("/privacy/") ||
    pathname === "/oauth" ||
    pathname.startsWith("/oauth/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/") ||
    pathname === "/claim" ||
    pathname.startsWith("/claim/")
  ) {
    return false
  }
  return true
}

export function readAnnouncementTimestamp(serverUrl: string): string | null {
  const key = announcementReadKey(serverUrl)
  try {
    if (typeof window !== "undefined") {
      const stored = window.localStorage.getItem(key)
      if (stored) {
        memoryReadAt.set(key, stored)
        return stored
      }
    }
  } catch {
    // Fall back to in-memory tracking when storage is blocked.
  }
  return memoryReadAt.get(key) ?? null
}

export function latestAnnouncementTimestamp(
  a: string | null | undefined,
  b: string | null | undefined
): string | null {
  const cleanA = a?.trim() || null
  const cleanB = b?.trim() || null
  if (!cleanA) return cleanB
  if (!cleanB) return cleanA
  const msA = Date.parse(cleanA)
  const msB = Date.parse(cleanB)
  if (!Number.isNaN(msA) && !Number.isNaN(msB)) {
    return msA >= msB ? cleanA : cleanB
  }
  return cleanB
}

export function markAnnouncementRead(serverUrl: string, publishedAt: string): void {
  const key = announcementReadKey(serverUrl)
  const current = readAnnouncementTimestamp(serverUrl)
  const next = latestAnnouncementTimestamp(current, publishedAt) ?? publishedAt
  memoryReadAt.set(key, next)
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(key, next)
    }
  } catch {
    // Keep the in-memory marker when storage is blocked.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ANNOUNCEMENT_READ_EVENT, { detail: { key, publishedAt: next } }))
  }
}

export function isAnnouncementUnread(
  announcement: PublicAnnouncement | null | undefined,
  readAt: string | null
): announcement is PublicAnnouncement {
  if (!announcement) return false
  if (!announcement.markdown || !announcement.markdown.trim()) return false
  if (!announcement.published_at) return false
  if (!readAt) return true
  const publishedMs = Date.parse(announcement.published_at)
  const readMs = Date.parse(readAt)
  if (!Number.isNaN(publishedMs) && !Number.isNaN(readMs)) {
    return publishedMs > readMs
  }
  return announcement.published_at !== readAt
}

export function clearAnnouncementMemoryForTests(): void {
  memoryReadAt.clear()
}
