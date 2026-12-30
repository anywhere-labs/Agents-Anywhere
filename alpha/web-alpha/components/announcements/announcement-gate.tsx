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
  latestAnnouncementTimestamp,
  markAnnouncementRead,
  readAnnouncementTimestamp,
} from "@/lib/announcements/read-state"
import {
  acknowledgePublicAnnouncement,
  fetchPublicAnnouncement,
  normalizeServerUrl,
  type PublicAnnouncement,
} from "@/lib/api/control-http"
import { intlLocale, type Locale } from "@/lib/i18n"
import { getDesktopBridge } from "@/lib/platform/desktop"

const RECHECK_INTERVAL_MS = 60_000

function formatAnnouncementTime(iso: string, locale: Locale): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date)
}

/**
 * Global service announcement gate:
 * - Polls `GET /announcement` on mount and throttled focus/visibility changes (also resolving Desktop's
 *   configured `controlUrl` before sign-in so offline-first Desktop users still see service notices).
 * - Merges server-synced `read_at` with localStorage read timestamps for cross-device dismissal sync.
 * - Prevents accidental outside-click / Escape dismissal so announcements require explicit acknowledgment.
 */
export function AnnouncementGate({
  serverUrl,
  getAccessToken,
}: {
  serverUrl: string | null | undefined
  getAccessToken?: () => Promise<string | null>
}) {
  const { t, locale } = useI18n()
  const pathname = usePathname()
  const [desktopControlUrl, setDesktopControlUrl] = useState<string | null>(null)

  useEffect(() => {
    if (serverUrl) return
    const bridge = getDesktopBridge()
    if (!bridge) return
    let alive = true
    void bridge.settings
      .get()
      .then((s) => {
        if (alive && s.controlUrl?.trim()) {
          setDesktopControlUrl(s.controlUrl.trim())
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [serverUrl])

  const effectiveServerUrl = serverUrl || desktopControlUrl
  const enabled = Boolean(effectiveServerUrl && announcementPathEnabled(pathname))
  const normalizedServer = effectiveServerUrl ? normalizeServerUrl(effectiveServerUrl) : null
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
        const token = getAccessToken ? await getAccessToken().catch(() => null) : null
        if (request.signal.aborted || disposed) return
        const result = await fetchPublicAnnouncement(normalizedServer, request.signal, token)
        if (request.signal.aborted || disposed) return
        const localReadAt = readAnnouncementTimestamp(normalizedServer)
        const mergedReadAt = latestAnnouncementTimestamp(localReadAt, result.read_at)
        if (mergedReadAt && mergedReadAt !== localReadAt) {
          markAnnouncementRead(normalizedServer, mergedReadAt)
        }
        setAnnouncement(isAnnouncementUnread(result.announcement, mergedReadAt) ? result.announcement : null)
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
  }, [enabled, getAccessToken, normalizedServer])

  if (!enabled || !normalizedServer || !announcement) return null

  const dismiss = () => {
    const publishedAt = announcement.published_at
    markAnnouncementRead(normalizedServer, publishedAt)
    setAnnouncement(null)
    if (getAccessToken) {
      void getAccessToken()
        .then((token) =>
          token ? acknowledgePublicAnnouncement(normalizedServer, publishedAt, token) : undefined
        )
        .catch(() => undefined)
    }
  }

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open, details) => {
        if (!open && details.reason !== "outside-press" && details.reason !== "escape-key") {
          dismiss()
        }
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
