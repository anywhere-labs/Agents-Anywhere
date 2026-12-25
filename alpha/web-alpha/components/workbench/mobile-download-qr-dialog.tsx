"use client"

import { useCallback, useMemo } from "react"
import { ArrowUpRightIcon, CameraIcon, CheckIcon } from "lucide-react"

import { CopyButton } from "@/components/copy-button"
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
import { getDesktopBridge } from "@/lib/platform/desktop"
import { officialDownloadPageUrl } from "@/lib/platform/download-url"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"

export function MobileDownloadQrDialog({
  open,
  onOpenChange,
  variant = "download",
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * `"upgrade"` is opened as a nested second dialog from `MobileLoginQrDialog` to create an
   * unmistakable visual shift and clearly instruct scanning with the phone's system camera
   * instead of an older in-app scanner.
   */
  variant?: "download" | "upgrade"
}) {
  const { t, locale } = useI18n()
  const bridge = getDesktopBridge()
  const downloadPageUrl = officialDownloadPageUrl(locale)

  const downloadQrSvg = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(downloadPageUrl, "M")
      return buildQrSvgPath(matrix, 4)
    } catch {
      return null
    }
  }, [downloadPageUrl])

  const openExternal = useCallback(
    (url: string) => {
      if (bridge) {
        void bridge.openExternal(url).catch(() => undefined)
        return
      }
      window.open(url, "_blank", "noopener,noreferrer")
    },
    [bridge]
  )

  const isUpgrade = variant === "upgrade"

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {isUpgrade ? t("mobileLogin.downloadDialogTitle") : t("mobileConnect.downloadDialogTitle")}
          </DialogTitle>
          <DialogDescription>
            {isUpgrade ? t("mobileLogin.downloadDialogDesc") : t("mobileConnect.downloadDialogDesc")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col items-center gap-4 py-1 text-center">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-warning/10 px-3 py-1 text-xs font-medium text-warning ring-1 ring-warning/25">
            <CameraIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t("mobileConnect.systemCameraBadge")}</span>
          </div>

          {downloadQrSvg && (
            <div className="aspect-square rounded-2xl bg-white p-3 ring-1 ring-border/60">
              <svg
                viewBox={`0 0 ${downloadQrSvg.viewBoxSize} ${downloadQrSvg.viewBoxSize}`}
                shapeRendering="crispEdges"
                role="img"
                aria-label={t("mobileConnect.downloadQrLabel")}
                className="block size-52"
              >
                <rect width={downloadQrSvg.viewBoxSize} height={downloadQrSvg.viewBoxSize} fill="white" />
                <path d={downloadQrSvg.pathData} fill="black" />
              </svg>
            </div>
          )}

          <p className="max-w-xs text-sm leading-relaxed text-muted-foreground text-pretty">
            {isUpgrade ? t("mobileLogin.downloadDialogHint") : t("mobileConnect.downloadQrHint")}
          </p>

          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => openExternal(downloadPageUrl)}>
              {t("mobileConnect.openDownloadPage")}
              <ArrowUpRightIcon data-icon="inline-end" className="size-3.5" aria-hidden="true" />
            </Button>
            <CopyButton
              value={downloadPageUrl}
              label={t("mobileConnect.copyLink")}
              copyFailedLabel={t("common.copyFailed")}
              variant="outline"
              size="sm"
            />
          </div>
        </div>

        {isUpgrade ? (
          <DialogFooter>
            <Button type="button" className="w-full" onClick={() => onOpenChange(false)}>
              <CheckIcon data-icon="inline-start" aria-hidden="true" />
              {t("mobileLogin.downloadedAction")}
            </Button>
          </DialogFooter>
        ) : (
          <DialogFooter showCloseButton />
        )}
      </DialogContent>
    </Dialog>
  )
}
