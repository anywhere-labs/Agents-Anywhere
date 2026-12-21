"use client"

import { useState } from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SmartphoneIcon,
} from "lucide-react"

import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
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
import { Skeleton } from "@/components/ui/skeleton"
import { MobileDownloadQrDialog } from "@/components/workbench/mobile-download-qr-dialog"
import { useMobileLoginQr } from "@/components/workbench/use-mobile-login-qr"

export function MobileLoginQrDialog({
  open,
  onOpenChange,
  postEnrollDeviceName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** When set, shows the Step-2 post-enrollment wording ("Scan to continue on your phone"). */
  postEnrollDeviceName?: string | null
}) {
  const { t } = useI18n()
  const [downloadDialogOpen, setDownloadDialogOpen] = useState(false)

  const {
    qrRecord,
    qrSvg,
    status,
    resolvedDevice,
    isApproved,
    loading,
    error,
    fullAccessRequired,
    upgradingFullAccess,
    upgradeUserCode,
    confirmBusy,
    formattedExpiry,
    canUpgradeFullAccess,
    mintQr,
    handleUpgradeFullAccess,
    handleConfirm,
  } = useMobileLoginQr({ active: open })

  const nestedDownloadOpen = open && downloadDialogOpen
  const showUpgradeNotice =
    !loading && !error && status !== "pending_web_confirm" && !isApproved

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!confirmBusy) {
          if (!next) setDownloadDialogOpen(false)
          onOpenChange(next)
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {postEnrollDeviceName ? t("mobileLogin.postEnrollTitle") : t("mobileLogin.dialogTitle")}
          </DialogTitle>
          <DialogDescription>
            {postEnrollDeviceName
              ? t("mobileLogin.postEnrollDesc", { device: postEnrollDeviceName })
              : t("mobileLogin.dialogDesc")}
          </DialogDescription>
        </DialogHeader>

        {loading && !qrRecord ? (
          <div role="status" aria-busy="true" className="flex flex-col items-center gap-3 py-4">
            <span className="sr-only">{t("common.loading")}</span>
            <Skeleton aria-hidden="true" className="size-56 rounded-2xl bg-foreground/10" />
            <Skeleton aria-hidden="true" className="h-4 w-36 rounded-full bg-foreground/10" />
          </div>
        ) : error ? (
          <div role="alert" className="flex flex-col items-center gap-3 rounded-2xl bg-muted/60 p-5 text-center">
            <p className="text-sm leading-relaxed text-destructive">{error}</p>
            {fullAccessRequired && canUpgradeFullAccess ? (
              upgradingFullAccess ? (
                <div className="flex flex-col items-center gap-2 text-xs text-muted-foreground">
                  <div className="flex items-center gap-1.5">
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                    <span>{t("mobileLogin.upgradeWaiting")}</span>
                  </div>
                  {upgradeUserCode && (
                    <span className="rounded-md bg-background px-2.5 py-1 font-mono text-sm font-medium tracking-wider text-foreground ring-1 ring-border">
                      {upgradeUserCode}
                    </span>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button type="button" size="sm" onClick={() => void handleUpgradeFullAccess()}>
                    <ExternalLinkIcon className="size-3.5" />
                    {t("mobileLogin.upgradeFullAccessAction")}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => void mintQr()}>
                    <RefreshCwIcon className="size-3.5" />
                    {t("wb.retry")}
                  </Button>
                </div>
              )
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => void mintQr()}>
                <RefreshCwIcon className="size-3.5" />
                {t("wb.retry")}
              </Button>
            )}
          </div>
        ) : status === "pending_web_confirm" ? (
          <div aria-live="polite" className="flex flex-col items-center gap-3 rounded-2xl bg-card p-5 text-center">
            <SmartphoneIcon className="size-7 stroke-[1.5] text-foreground" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-base font-semibold text-foreground">
                {t("mobileLogin.confirmHeading", { device: resolvedDevice })}
              </p>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {t("mobileLogin.confirmBody")}
              </p>
            </div>
          </div>
        ) : isApproved ? (
          <div aria-live="polite" className="flex flex-col items-center gap-3 rounded-2xl bg-card p-5 text-center">
            <CheckCircle2Icon className="size-10 text-success" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-base font-semibold text-foreground">
                {t("mobileLogin.approvedTitle", { device: resolvedDevice })}
              </p>
              <p className="text-sm text-muted-foreground">{t("mobileLogin.approvedDesc")}</p>
            </div>
          </div>
        ) : status === "rejected" || status === "expired" ? (
          <div aria-live="polite" className="flex flex-col items-center gap-3 rounded-2xl bg-card p-5 text-center">
            <p className="text-sm text-muted-foreground">
              {status === "rejected" ? t("mobileLogin.rejectedNotice") : t("mobileLogin.expired")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void mintQr()}>
              <RefreshCwIcon className="size-3.5" />
              {t("mobileLogin.refreshQr")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 py-1">
            {qrSvg && (
              <div className="rounded-2xl bg-white p-3 ring-1 ring-border/60">
                <svg
                  viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label={t("mobileLogin.dialogTitle")}
                  className="size-52"
                >
                  <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="white" />
                  <path d={qrSvg.pathData} fill="black" />
                </svg>
              </div>
            )}
            <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
              {formattedExpiry && <span>{t("mobileLogin.expiresAt", { time: formattedExpiry })}</span>}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={loading}
                onClick={() => void mintQr()}
              >
                <RefreshCwIcon className="size-3" />
                {t("mobileLogin.refreshQr")}
              </Button>
            </div>
          </div>
        )}

        {showUpgradeNotice && (
          <div
            role="note"
            className="flex flex-col gap-3 rounded-2xl bg-warning/10 p-4 ring-1 ring-warning/30"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {t("mobileLogin.upgradeNoticeTitle")}
                </p>
                <p className="text-sm leading-relaxed text-muted-foreground text-pretty">
                  {t("mobileLogin.upgradeNoticeBody")}
                  <HelpLearnMoreLink
                    href="/help/mobile#troubleshooting"
                    label={t("mobileLogin.troubleshootingLink")}
                    onNavigate={() => {
                      setDownloadDialogOpen(false)
                      onOpenChange(false)
                    }}
                  />
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full border-warning/35 bg-background/85 text-foreground hover:bg-background"
              onClick={() => setDownloadDialogOpen(true)}
            >
              <DownloadIcon data-icon="inline-start" aria-hidden="true" />
              {t("mobileLogin.downloadLatestAction")}
            </Button>
          </div>
        )}

        {status === "pending_web_confirm" ? (
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={confirmBusy}
              onClick={() => void handleConfirm(false)}
            >
              {t("mobileLogin.rejectAction")}
            </Button>
            <Button
              type="button"
              disabled={confirmBusy}
              onClick={() => void handleConfirm(true)}
            >
              {confirmBusy && <LoaderCircleIcon className="size-4 animate-spin" />}
              {t("mobileLogin.approveAction")}
            </Button>
          </DialogFooter>
        ) : postEnrollDeviceName ? (
          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-xs text-muted-foreground">{t("mobileLogin.laterInSettings")}</span>
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t("mobileLogin.doneAction")}
            </Button>
          </div>
        ) : (
          <DialogFooter showCloseButton />
        )}

        <MobileDownloadQrDialog
          open={nestedDownloadOpen}
          onOpenChange={setDownloadDialogOpen}
          variant="upgrade"
        />
      </DialogContent>
    </Dialog>
  )
}
