"use client"

import { useMemo } from "react"
import { toast } from "sonner"

import { ThreadEnvContext, type OpenTarget, type ThreadEnv } from "@/components/conversation/env"
import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { getDesktopBridge } from "@/lib/platform/desktop"

function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:"
  } catch {
    return false
  }
}

/**
 * Renders `<Markdown>` outside a conversation thread with a real `ThreadEnvContext`
 * so links open safely (via Desktop `openExternal` or `_blank` with `noopener`) and code copy works.
 */
export function AnnouncementMarkdown({
  text,
  size = "reading",
  animate = true,
  className,
}: {
  text: string
  size?: "reading" | "compact"
  animate?: boolean
  className?: string
}) {
  const { t } = useI18n()

  const env = useMemo<ThreadEnv>(
    () => ({
      me: "",
      approvals: "inline",
      reduceMotion: false,
      imageSrc: () => "",
      answer: () => undefined,
      open: (target: OpenTarget) => {
        if (target.kind !== "url" || !isSafeExternalUrl(target.url)) return
        const bridge = getDesktopBridge()
        if (bridge) {
          void bridge.openExternal(target.url)
        } else {
          window.open(target.url, "_blank", "noopener,noreferrer")
        }
      },
      copy: (value: string) => {
        void navigator.clipboard
          ?.writeText(value)
          .then(() => toast.success(t("common.copied")))
          .catch(() => toast.error(t("common.copyFailed")))
      },
    }),
    [t]
  )

  return (
    <ThreadEnvContext.Provider value={env}>
      <Markdown size={size} animate={animate} className={className}>
        {text}
      </Markdown>
    </ThreadEnvContext.Provider>
  )
}
