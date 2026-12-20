"use client"

import { useCallback, useMemo, useState } from "react"
import Link from "next/link"
import { ArrowUpRightIcon, ChevronRightIcon, DownloadIcon, QrCodeIcon } from "lucide-react"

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
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { officialDownloadPageUrl } from "@/lib/platform/download-url"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"
import { useWorkbench } from "@/lib/state/workbench-context"

const MULTI_DEVICE_ASSETS = {
  macbook: { src: "/mobile-connect/macbook-overhead.webp", width: 1364, height: 1300 },
  iphone: { src: "/mobile-connect/iphone.webp", width: 720, height: 1487 },
  ipad: { src: "/mobile-connect/ipad.webp", width: 1500, height: 1067 },
  iphoneDuo: { src: "/mobile-connect/iphone-duo.webp", width: 1500, height: 1090 },
} as const

export function MobileConnectPage() {
  const { t, locale } = useI18n()
  const { activeAccount, desktopState, devices } = useWorkbench()
  const { openMobileLoginQr, openSignIn } = useWorkbenchUi()
  const bridge = getDesktopBridge()
  const desktopMode = isDesktopApp()

  const [downloadDialogOpen, setDownloadDialogOpen] = useState(false)

  const localDeviceId = useMemo(() => {
    if (!desktopMode) return null
    return (
      desktopState?.status?.device_id ??
      desktopState?.localConnection?.deviceId ??
      devices.find((d) => d.is_local)?.id ??
      null
    )
  }, [desktopMode, desktopState, devices])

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

  const handleScanLogin = useCallback(() => {
    if (!activeAccount) {
      openSignIn()
      return
    }
    openMobileLoginQr()
  }, [activeAccount, openMobileLoginQr, openSignIn])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" variant="compact" layers={2} className="z-10 hidden md:block" />
      <div
        data-soft-edge-scroller=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] scroll-pt-18 pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)]"
      >
        <div className="mx-auto flex w-full max-w-6xl flex-col items-center px-4 pt-12 pb-16 sm:px-8 sm:pt-16 md:px-10 md:pt-20">
          {/* Editorial hero matching AA landing page first-screen rhythm */}
          <section
            aria-labelledby="mobile-connect-hero-title"
            className="flex max-w-2xl flex-col items-center text-center"
          >
            <p className="text-sm font-medium tracking-tight text-muted-foreground">
              {t("mobileConnect.eyebrow")}
            </p>
            <h1
              id="mobile-connect-hero-title"
              className="mt-4 font-heading text-4xl leading-[1.15] font-semibold tracking-tight text-foreground sm:text-5xl"
            >
              <span className="block">{t("mobileConnect.heroLine1")}</span>
              <span className="block">
                <span className="orches-hero-sheen">{t("mobileConnect.heroLine2")}</span>
              </span>
            </h1>
            <p className="mt-5 max-w-2xl whitespace-pre-line text-base leading-relaxed text-muted-foreground text-pretty">
              {t("mobileConnect.heroBody")}
            </p>

            {/* Primary pair of actions: Scan to Sign In (existing dialog) & Scan to Download (official site QR) */}
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Button type="button" size="lg" onClick={handleScanLogin}>
                <QrCodeIcon data-icon="inline-start" aria-hidden="true" />
                {activeAccount
                  ? t("mobileConnect.scanLoginAction")
                  : t("mobileConnect.signInToScanAction")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={() => setDownloadDialogOpen(true)}
              >
                <DownloadIcon data-icon="inline-start" aria-hidden="true" />
                {t("mobileConnect.scanDownloadAction")}
              </Button>
            </div>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
              <span>{t("mobileConnect.platformRoster")}</span>
              {localDeviceId && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/50">
                    ·
                  </span>
                  <Link
                    href={buildDeviceSettingsDeepLink(localDeviceId, "lan")}
                    className="inline-flex items-center gap-0.5 font-medium text-foreground/85 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    {t("mobileConnect.lanSignpostAction")}
                    <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                  </Link>
                </>
              )}
            </div>
          </section>

          {/* Multi-device hardware constellation copied from AA landing page first screen */}
          <figure className="mt-12 w-full sm:mt-14">
            <div
              role="img"
              aria-label={t("mobileConnect.showcaseAlt")}
              className="mx-auto w-full max-w-[1120px] rounded-card bg-black px-5 py-7 sm:px-9 sm:py-10 dark:rounded-none dark:bg-transparent dark:p-0"
            >
              <div className="grid grid-cols-[minmax(0,580fr)_minmax(0,145fr)_minmax(0,415fr)] items-center gap-4 sm:gap-8 lg:gap-11">
                <div className="flex min-w-0 flex-col items-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={MULTI_DEVICE_ASSETS.macbook.src}
                    width={MULTI_DEVICE_ASSETS.macbook.width}
                    height={MULTI_DEVICE_ASSETS.macbook.height}
                    alt=""
                    decoding="async"
                    className="h-auto w-full select-none"
                  />
                </div>
                <div className="flex min-w-0 flex-col items-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={MULTI_DEVICE_ASSETS.iphone.src}
                    width={MULTI_DEVICE_ASSETS.iphone.width}
                    height={MULTI_DEVICE_ASSETS.iphone.height}
                    alt=""
                    decoding="async"
                    className="h-auto w-[94%] select-none"
                  />
                </div>
                <div className="flex min-w-0 flex-col items-center gap-3 sm:gap-5">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={MULTI_DEVICE_ASSETS.ipad.src}
                    width={MULTI_DEVICE_ASSETS.ipad.width}
                    height={MULTI_DEVICE_ASSETS.ipad.height}
                    alt=""
                    decoding="async"
                    className="h-auto w-full select-none"
                  />
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={MULTI_DEVICE_ASSETS.iphoneDuo.src}
                    width={MULTI_DEVICE_ASSETS.iphoneDuo.width}
                    height={MULTI_DEVICE_ASSETS.iphoneDuo.height}
                    alt=""
                    decoding="async"
                    className="h-auto w-[82%] select-none"
                  />
                </div>
              </div>
            </div>
            <figcaption className="mx-auto mt-6 max-w-2xl text-center text-xs leading-relaxed text-muted-foreground sm:text-sm">
              {t("mobileConnect.showcaseCaption")}
            </figcaption>
          </figure>
        </div>
      </div>

      {/* Scan to download dialog: QR code pointing directly to the official download page */}
      <Dialog open={downloadDialogOpen} onOpenChange={setDownloadDialogOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("mobileConnect.downloadDialogTitle")}</DialogTitle>
            <DialogDescription>{t("mobileConnect.downloadDialogDesc")}</DialogDescription>
          </DialogHeader>

          <div className="flex flex-col items-center gap-4 py-2 text-center">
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

            <p className="max-w-xs text-xs leading-relaxed text-muted-foreground text-pretty">
              {t("mobileConnect.downloadQrHint")}
            </p>

            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                onClick={() => openExternal(downloadPageUrl)}
              >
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

          <DialogFooter showCloseButton />
        </DialogContent>
      </Dialog>
    </div>
  )
}
