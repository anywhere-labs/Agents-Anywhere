import { afterEach, describe, expect, it } from "vitest"

import {
  announcementPathEnabled,
  clearAnnouncementMemoryForTests,
  isAnnouncementUnread,
  markAnnouncementRead,
  readAnnouncementTimestamp,
} from "@/lib/announcements/read-state"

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

  it("tracks read state independently per server URL", () => {
    markAnnouncementRead("https://a.example.com/", "2026-12-07T04:00:00Z")
    expect(readAnnouncementTimestamp("https://a.example.com")).toBe("2026-12-07T04:00:00Z")
    expect(readAnnouncementTimestamp("https://b.example.com")).toBeNull()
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
})
