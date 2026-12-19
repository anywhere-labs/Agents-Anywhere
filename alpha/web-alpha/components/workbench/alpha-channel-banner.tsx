"use client"

// Subtle, restrained, non-blocking dismissible Alpha channel indicator rendered ONLY when
// the app is running in the Alpha channel (`channel === "alpha"`). Renders nothing on Stable/Beta.

import { useState } from "react"
import { XIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import {
  extractHostnameFromUrl,
  resolveAppChannel,
  type AppChannel,
} from "@/lib/channel"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { cn } from "@/lib/utils"

const ALPHA_BANNER_DISMISSED_KEY = "aa.alpha.banner.dismissed"

function readDismissed(): boolean {
  if (typeof window === "undefined") return false
  try {
    return window.sessionStorage.getItem(ALPHA_BANNER_DISMISSED_KEY) === "1"
  } catch {
    return false
  }
}

export function resolveClientAppChannel(opts?: {
  serverUrl?: string | null
  serverChannel?: AppChannel | null
  channelOverride?: AppChannel
}): AppChannel {
  if (opts?.channelOverride) return opts.channelOverride
  const bridge = getDesktopBridge()
  const browserHostname = typeof window !== "undefined" ? window.location.hostname : undefined
  const serverHostname = extractHostnameFromUrl(opts?.serverUrl)
  if (
    resolveAppChannel({
      envChannel: process.env.NEXT_PUBLIC_AA_CHANNEL,
      hostname: browserHostname,
      desktopChannel: bridge?.channel,
      serverChannel: opts?.serverChannel,
    }) === "alpha"
  ) {
    return "alpha"
  }
  if (serverHostname && resolveAppChannel({ hostname: serverHostname }) === "alpha") {
    return "alpha"
  }
  return "release"
}

export function AlphaChannelBanner({
  offsetBelowHeader = false,
  serverUrl,
  serverChannel,
  channelOverride,
}: {
  offsetBelowHeader?: boolean
  serverUrl?: string | null
  serverChannel?: AppChannel | null
  channelOverride?: AppChannel
}) {
  const { t } = useI18n()
  const [dismissed, setDismissed] = useState(readDismissed)
  const activeChannel = resolveClientAppChannel({
    serverUrl,
    serverChannel,
    channelOverride,
  })

  if (activeChannel !== "alpha" || dismissed) {
    return null
  }

  const handleDismiss = () => {
    setDismissed(true)
    try {
      window.sessionStorage.setItem(ALPHA_BANNER_DISMISSED_KEY, "1")
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }

  return (
    <div
      data-slot="alpha-channel-banner"
      role="status"
      aria-live="polite"
      className={cn(
        "pointer-events-none absolute inset-x-0 z-25 flex justify-center px-3 transition-[top] duration-200 motion-reduce:transition-none md:px-44",
        offsetBelowHeader
          ? "top-[calc(3.75rem+env(safe-area-inset-top,0px))] group-has-[[data-slot=status-capsule-host]]/workbench-pane:top-[calc(6.375rem+env(safe-area-inset-top,0px))]"
          : "top-[calc(3.75rem+env(safe-area-inset-top,0px))] group-has-[[data-slot=status-capsule-host]]/workbench-pane:top-[calc(6.375rem+env(safe-area-inset-top,0px))] md:top-[calc(0.75rem+env(safe-area-inset-top,0px))] md:group-has-[[data-slot=status-capsule-host]]/workbench-pane:top-[calc(3.25rem+env(safe-area-inset-top,0px))]"
      )}
    >
      <div
        title={t("channel.alphaNotice")}
        className={cn(
          "desktop-no-drag pointer-events-auto inline-flex h-8 max-w-full items-center gap-2 rounded-full border border-warning/25 px-2.5 text-xs font-normal text-muted-foreground",
          GLASS_PILL_SURFACE,
          "bg-popover/88 dark:bg-popover/84"
        )}
      >
        <Badge variant="warning" data-slot="alpha-channel-banner-pill" className="shrink-0">
          {t("channel.alphaBadge")}
        </Badge>
        <span className="min-w-0 truncate text-foreground/90">{t("channel.alphaNotice")}</span>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label={t("channel.alphaBannerDismiss")}
          title={t("channel.alphaBannerDismiss")}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
