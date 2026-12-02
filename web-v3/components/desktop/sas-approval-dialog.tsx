"use client"

// Global SAS Pairing Approval Dialog for Desktop (docs/v3/next-architecture-proposal.md §1.9 & §4.2).
// Pops up anywhere in the Desktop workbench whenever a remote client requests pairing with this encrypted machine.

import { useState } from "react"
import { ShieldCheckIcon, ShieldXIcon } from "lucide-react"
import { toast } from "sonner"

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
import { getDesktopBridge, type LocalAdminPairing } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"

export function SasApprovalDialog() {
  const { t } = useI18n()
  const { desktopState, refreshDesktopState } = useWorkbench()
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set())

  const awaiting: LocalAdminPairing | null =
    desktopState?.pendingPairings.find(
      (p) => p.status === "awaiting_approval" && !dismissedIds.has(p.pairing_id)
    ) ?? null

  if (!awaiting) return null

  const resolve = async (decision: "approve" | "reject") => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    setResolvingId(awaiting.pairing_id)
    try {
      await bridge.pairings.resolve({
        pairingId: awaiting.pairing_id,
        decision,
        sasCode: awaiting.sas_code ?? undefined,
      })
      toast.success(decision === "approve" ? t("desktop.sasApproved") : t("desktop.sasRejected"))
      await refreshDesktopState()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setResolvingId(null)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && resolvingId === null) {
          setDismissedIds((prev) => new Set(prev).add(awaiting.pairing_id))
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheckIcon className="size-5 text-success" />
            {t("desktop.sasApprovalTitle")}
          </DialogTitle>
          <DialogDescription>{t("desktop.sasApprovalDesc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="rounded-2xl bg-background px-5 py-6 text-center">
            <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
              {t("devices.sasCodeLabel")}
            </p>
            <p className="mt-2 font-mono text-3xl font-semibold tracking-widest text-foreground tabular-nums select-all">
              {awaiting.sas_code ?? "----"}
            </p>
          </div>

          <div className="space-y-1.5 rounded-xl bg-background p-4 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{t("desktop.sasClientLabel")}</span>
              <span className="truncate font-medium text-foreground">{awaiting.client_label}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{t("devices.platform")}</span>
              <span className="font-mono text-foreground">{awaiting.platform ?? "unknown"}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{t("devices.pairFingerprint")}</span>
              <span className="truncate font-mono text-muted-foreground">
                {awaiting.client_pub.slice(0, 16)}…
              </span>
            </div>
          </div>

          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("desktop.sasApprovalWarning")}
          </p>
        </div>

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
            <ShieldCheckIcon className="size-4" />
            {t("desktop.sasApprove")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
