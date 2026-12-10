import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

import {
  announcementPathEnabled,
  clearAnnouncementMemoryForTests,
  isAnnouncementUnread,
  latestAnnouncementTimestamp,
  markAnnouncementRead,
  readAnnouncementTimestamp,
} from "@/lib/announcements/read-state"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("announcements read-state", () => {
  afterEach(() => {
    clearAnnouncementMemoryForTests()
    if (typeof window !== "undefined") window.localStorage.clear()
  })

  it("treats empty or missing announcements as read", () => {
    expect(isAnnouncementUnread(null, null)).toBe(false)
    expect(isAnnouncementUnread({ markdown: "   ", published_at: "2026-12-07T00:00:00Z" }, null)).toBe(false)
    expect(isAnnouncementUnread({ markdown: "Hello", published_at: "" }, null)).toBe(false)
  })

  it("compares published_at against acknowledged timestamp", () => {
    const ann = { markdown: "Maintenance tonight", published_at: "2026-12-07T04:00:00Z" }
    expect(isAnnouncementUnread(ann, null)).toBe(true)
    expect(isAnnouncementUnread(ann, "2026-12-07T03:00:00Z")).toBe(true)
    expect(isAnnouncementUnread(ann, "2026-12-07T04:00:00Z")).toBe(false)
    expect(isAnnouncementUnread(ann, "2026-12-07T05:00:00Z")).toBe(false)
  })

  it("tracks read state independently per server URL and stays monotonic", () => {
    markAnnouncementRead("https://a.example.com/", "2026-12-07T04:00:00Z")
    markAnnouncementRead("https://a.example.com/", "2026-12-07T02:00:00Z")
    expect(readAnnouncementTimestamp("https://a.example.com")).toBe("2026-12-07T04:00:00Z")
    expect(readAnnouncementTimestamp("https://b.example.com")).toBeNull()
    expect(latestAnnouncementTimestamp("2026-12-07T04:00:00Z", "2026-12-07T06:00:00Z")).toBe("2026-12-07T06:00:00Z")
    expect(latestAnnouncementTimestamp("2026-12-07T08:00:00Z", "2026-12-07T06:00:00Z")).toBe("2026-12-07T08:00:00Z")
  })

  it("suppresses modal on admin, legal, and oauth routes", () => {
    expect(announcementPathEnabled("/")).toBe(true)
    expect(announcementPathEnabled("/sign-in")).toBe(true)
    expect(announcementPathEnabled("/devices/dev-1")).toBe(true)
    expect(announcementPathEnabled("/admin")).toBe(false)
    expect(announcementPathEnabled("/admin/announcements")).toBe(false)
    expect(announcementPathEnabled("/terms")).toBe(false)
    expect(announcementPathEnabled("/privacy")).toBe(false)
    expect(announcementPathEnabled("/oauth/authorize")).toBe(false)
    expect(announcementPathEnabled("/claim")).toBe(false)
  })

  it("prevents accidental outside-click / Escape dismissal and falls back to Desktop controlUrl pre-login", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/announcements/announcement-gate.tsx"), "utf8")
    expect(src).toContain("disablePointerDismissal")
    expect(src).toContain('details.reason !== "outside-press"')
    expect(src).toContain('details.reason !== "escape-key"')
    expect(src).toContain("getDesktopBridge()")
    expect(src).toContain("acknowledgePublicAnnouncement")
  })
})
