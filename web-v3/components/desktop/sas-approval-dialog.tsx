"use client"

// Global 4-Stage SAS Pairing Approval Dialog for Desktop (`docs/v3/next-architecture-proposal.md` §1.9 & §4.2):
//   Stage 1 (`awaiting_allow`): Shows requester name/platform -> "Reject" or "Allow pairing" (`decision="allow"`).
//   Transitional (`pending_reveal`): Exchanging keys & waiting for client reveal.
//   Stage 2 (`awaiting_approval`): Displays generated 8-char `XXXX-XXXX` code -> "Reject" or "Code matches, confirm" (`decision="approve"`).

import { useEffect, useState } from "react"
import { LoaderCircleIcon, ShieldAlertIcon, ShieldCheckIcon, ShieldXIcon, UsersIcon, WifiIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { getDesktopBridge, type LocalAdminPairing } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"

function formatPlatformName(platform: string | null | undefined): string {
  switch ((platform ?? "").toLowerCase()) {
    case "darwin":
    case "macos":
      return "macOS"
    case "win32":
    case "windows":
      return "Windows"
    case "linux":
      return "Linux"
    case "ios":
      return "iOS"
    case "android":
      return "Android"
    case "web":
      return "Web"
    default:
      return platform || "—"
  }
}

function isActionableStatus(status: LocalAdminPairing["status"]): boolean {
  return status === "awaiting_allow" || status === "pending_reveal" || status === "awaiting_approval"
}

export function SasApprovalDialog() {
  const { t } = useI18n()
  const { desktopState, refreshDesktopState } = useWorkbench()
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set())
  const [nowMs, setNowMs] = useState(() => Date.now())

  const allPending: LocalAdminPairing[] =
    desktopState?.pendingPairings.filter((p) => isActionableStatus(p.status)) ?? []
  const awaiting: LocalAdminPairing | null =
    allPending.find((p) => !dismissedIds.has(p.pairing_id)) ?? null

  useEffect(() => {
    if (allPending.length === 0) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [allPending.length])

  if (allPending.length === 0) return null

  if (!awaiting) {
    return (
      <div className="fixed right-4 bottom-4 z-50 flex items-center gap-3 rounded-2xl bg-card px-4 py-2.5 shadow-lg ring-1 ring-border">
        <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
        <span className="text-xs font-medium text-foreground">
          {t("desktop.sasPendingBanner", { count: allPending.length })}
        </span>
        <Button size="xs" onClick={() => setDismissedIds(new Set())}>
          {t("desktop.sasReviewPending")}
        </Button>
      </div>
    )
  }

  const remainingSeconds = Math.max(0, Math.ceil((Date.parse(awaiting.expires_at) - nowMs) / 1000))

  const resolve = async (decision: "allow" | "approve" | "reject") => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    setResolvingId(awaiting.pairing_id)
    try {
      await bridge.pairings.resolve({
        pairingId: awaiting.pairing_id,
        decision,
        sasCode: decision === "approve" ? (awaiting.sas_code ?? undefined) : undefined,
      })
      if (decision === "allow") toast.message(t("desktop.sasAllowed"))
      else if (decision === "approve") toast.success(t("desktop.sasApproved"))
      else toast.success(t("desktop.sasRejected"))
      await refreshDesktopState()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setResolvingId(null)
    }
  }

  const stage = awaiting.status
  const isCollaborator = awaiting.role === "collaborator"
  const isLanPairing = awaiting.surface === "lan" || awaiting.profile_id === "__lan__"
  const requesterLabel =
    awaiting.requester_display_name?.trim() ||
    awaiting.requester_email?.trim() ||
    t("desktop.sasCollaboratorRequester")
  const requesterDetail =
    awaiting.requester_display_name?.trim() && awaiting.requester_email?.trim()
      ? `${awaiting.requester_display_name.trim()} (${awaiting.requester_email.trim()})`
      : requesterLabel

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && resolvingId === null) {
          setDismissedIds((prev) => new Set(prev).add(awaiting.pairing_id))
        }
      }}
    >
      <DialogContent className="sm:max-w-md" data-pairing-role={isCollaborator ? "collaborator" : "owner"}>
        <DialogHeader>
          {(isCollaborator || isLanPairing) && (
            <div className="mb-1 flex flex-wrap items-center gap-1.5">
              {isLanPairing && (
                <Badge variant="secondary">
                  <WifiIcon className="size-3" />
                  {t("lan.pairingSurfaceBadge")}
                </Badge>
              )}
              {isCollaborator && (
                <Badge variant="warning">
                  <UsersIcon className="size-3" />
                  {t("desktop.sasCollaboratorBadge")}
                </Badge>
              )}
            </div>
          )}
          <DialogTitle className="flex items-center gap-2">
            {isCollaborator ? (
              <UsersIcon className="size-5 text-warning" />
            ) : (
              <ShieldCheckIcon className="size-5 text-success" />
            )}
            {stage === "awaiting_approval"
              ? isCollaborator
                ? t("desktop.sasCollaboratorApprovalTitle")
                : t("desktop.sasApprovalTitle")
              : isCollaborator
                ? t("desktop.sasCollaboratorRequestTitle")
                : t("desktop.sasRequestTitle")}
          </DialogTitle>
          <DialogDescription>
            {stage === "awaiting_approval"
              ? isCollaborator
                ? t("desktop.sasCollaboratorApprovalDesc", { requester: requesterLabel })
                : t("desktop.sasApprovalDesc", { client: awaiting.client_label })
              : isCollaborator
                ? t("desktop.sasCollaboratorRequestDesc", {
                    requester: requesterLabel,
                    client: awaiting.client_label,
                  })
                : t("desktop.sasRequestDesc", { client: awaiting.client_label })}
          </DialogDescription>
        </DialogHeader>

        {stage === "awaiting_allow" ? (
          <div className="min-w-0 space-y-4">
            <div className="space-y-2 rounded-2xl bg-background p-4 text-xs">
              {isCollaborator && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{t("desktop.sasCollaboratorRequester")}</span>
                  <span className="truncate font-medium text-foreground">{requesterDetail}</span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{t("desktop.sasClientLabel")}</span>
                <span className="truncate font-medium text-foreground">{awaiting.client_label}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{t("devices.platform")}</span>
                <span className="text-foreground">{formatPlatformName(awaiting.platform)}</span>
              </div>
            </div>
            <p className="text-center text-xs text-muted-foreground tabular-nums">
              {t("desktop.sasExpiresIn", { seconds: remainingSeconds })}
            </p>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={resolvingId !== null}
                onClick={() => void resolve("reject")}
              >
                <ShieldXIcon className="size-4" />
                {t("desktop.sasReject")}
              </Button>
              <Button
                type="button"
                disabled={resolvingId !== null}
                onClick={() => void resolve("allow")}
              >
                {resolvingId === awaiting.pairing_id ? (
                  <LoaderCircleIcon className="size-4 animate-spin" />
                ) : (
                  <ShieldCheckIcon className="size-4" />
                )}
                {isCollaborator ? t("desktop.sasAllowCollaborator") : t("desktop.sasAllow")}
              </Button>
            </DialogFooter>
          </div>
        ) : stage === "pending_reveal" ? (
          <div className="min-w-0 space-y-4">
            <div className="space-y-2 rounded-2xl bg-background px-5 py-7 text-center">
              <LoaderCircleIcon className="mx-auto size-6 animate-spin text-muted-foreground" />
              <p className="text-sm text-foreground">{t("desktop.sasExchanging")}</p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {t("desktop.sasExpiresIn", { seconds: remainingSeconds })}
              </p>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={resolvingId !== null}
                onClick={() => void resolve("reject")}
              >
                {t("desktop.sasReject")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="min-w-0 space-y-4">
            <div className="rounded-2xl bg-background px-5 py-6 text-center">
              <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {t("devices.sasCodeLabel")}
              </p>
              <p className="mt-2 font-mono text-3xl font-semibold tracking-widest text-foreground tabular-nums select-all">
                {awaiting.sas_code ?? "----"}
              </p>
              <p className="mt-2 text-xs text-muted-foreground tabular-nums">
                {t("desktop.sasExpiresIn", { seconds: remainingSeconds })}
              </p>
            </div>

            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("desktop.sasApprovalWarning")}
            </p>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={resolvingId !== null}
                onClick={() => void resolve("reject")}
              >
                <ShieldXIcon className="size-4" />
                {t("desktop.sasReject")}
              </Button>
              <Button
                type="button"
                disabled={resolvingId !== null}
                onClick={() => void resolve("approve")}
              >
                {resolvingId === awaiting.pairing_id ? (
                  <LoaderCircleIcon className="size-4 animate-spin" />
                ) : (
                  <ShieldCheckIcon className="size-4" />
                )}
                {isCollaborator ? t("desktop.sasApproveCollaborator") : t("desktop.sasApprove")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
