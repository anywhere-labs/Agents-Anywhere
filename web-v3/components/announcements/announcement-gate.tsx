"use client"

import { useEffect, useState } from "react"
import { usePathname } from "next/navigation"
import { MegaphoneIcon } from "lucide-react"

import { AnnouncementMarkdown } from "@/components/announcements/announcement-markdown"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  ANNOUNCEMENT_READ_EVENT,
  announcementPathEnabled,
  announcementReadKey,
  isAnnouncementUnread,
  markAnnouncementRead,
  readAnnouncementTimestamp,
} from "@/lib/announcements/read-state"
import {
  fetchPublicAnnouncement,
  normalizeServerUrl,
  type PublicAnnouncement,
} from "@/lib/api/control-http"
import { intlLocale } from "@/lib/i18n"

const RECHECK_INTERVAL_MS = 60_000

function formatAnnouncementTime(iso: string, locale: "en" | "zh-CN"): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date)
}

/**
 * Global v2-parity service announcement gate: polls `GET /announcement` on mount and
 * on throttled focus/visibility changes, shows a Markdown modal when `published_at`
 * is newer than the last acknowledged timestamp for this server, and syncs dismissal
 * across tabs.
 */
export function AnnouncementGate({ serverUrl }: { serverUrl: string | null | undefined }) {
  const { t, locale } = useI18n()
  const pathname = usePathname()
  const enabled = Boolean(serverUrl && announcementPathEnabled(pathname))
  const normalizedServer = serverUrl ? normalizeServerUrl(serverUrl) : null
  const [announcement, setAnnouncement] = useState<PublicAnnouncement | null>(null)

  useEffect(() => {
    if (!enabled || !normalizedServer) {
      queueMicrotask(() => setAnnouncement(null))
      return
    }
    const readKey = announcementReadKey(normalizedServer)
    let controller: AbortController | null = null
    let lastCheck = 0
    let disposed = false

    const check = async (force = false) => {
      if (disposed) return
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      if (!force && Date.now() - lastCheck < RECHECK_INTERVAL_MS) return
      lastCheck = Date.now()
      controller?.abort()
      const request = new AbortController()
      controller = request
      try {
        const result = await fetchPublicAnnouncement(normalizedServer, request.signal)
        if (request.signal.aborted || disposed) return
        const readAt = readAnnouncementTimestamp(normalizedServer)
        setAnnouncement(isAnnouncementUnread(result.announcement, readAt) ? result.announcement : null)
      } catch {
        // Announcements are optional; transient network or endpoint errors must not block the app.
      }
    }

    const onFocus = () => {
      void check(false)
    }

    const onRead = (event: Event) => {
      if (event instanceof StorageEvent && event.key !== readKey) return
      if (event instanceof CustomEvent && event.detail?.key && event.detail.key !== readKey) return
      const readAt = readAnnouncementTimestamp(normalizedServer)
      setAnnouncement((current) => (isAnnouncementUnread(current, readAt) ? current : null))
    }

    void check(true)
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onFocus)
    window.addEventListener("storage", onRead)
    window.addEventListener(ANNOUNCEMENT_READ_EVENT, onRead)
    return () => {
      disposed = true
      controller?.abort()
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onFocus)
      window.removeEventListener("storage", onRead)
      window.removeEventListener(ANNOUNCEMENT_READ_EVENT, onRead)
    }
  }, [enabled, normalizedServer])

  if (!enabled || !normalizedServer || !announcement) return null

  const dismiss = () => {
    markAnnouncementRead(normalizedServer, announcement.published_at)
    setAnnouncement(null)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss()
      }}
    >
      <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MegaphoneIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>{t("announcement.title")}</span>
          </DialogTitle>
          <DialogDescription>
            {t("announcement.publishedAt", {
              time: formatAnnouncementTime(announcement.published_at, locale),
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto pr-1 text-sm leading-relaxed wrap-anywhere">
          <AnnouncementMarkdown text={announcement.markdown} />
        </div>
        <DialogFooter>
          <Button type="button" onClick={dismiss}>
            {t("announcement.acknowledge")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
