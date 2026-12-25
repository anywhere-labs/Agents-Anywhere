"use client"

// Inline 4-stage SAS pairing review list for local Desktop surfaces (Device Settings › Encryption and Settings › Local),
// so pending cross-device pairing requests can always be inspected and approved/rejected graphically even after closing
// the floating SasApprovalDialog.
import { useEffect, useState } from "react"
import { LoaderCircleIcon, ShieldCheckIcon, ShieldXIcon, UsersIcon, WifiIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getDesktopBridge, type LocalAdminPairing } from "@/lib/platform/desktop"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"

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

export function isActionablePairingStatus(status: LocalAdminPairing["status"]): boolean {
  return status === "awaiting_allow" || status === "pending_reveal" || status === "awaiting_approval"
}

export function PendingPairingsList({ onResolved }: { onResolved?: () => void }) {
  const { t, locale } = useI18n()
  const optionalWorkbench = useOptionalWorkbench()
  const desktopState = optionalWorkbench?.desktopState ?? null
  const refreshDesktopState = optionalWorkbench?.refreshDesktopState
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const pending = desktopState?.pendingPairings.filter((p) => isActionablePairingStatus(p.status)) ?? []

  useEffect(() => {
    if (pending.length === 0) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [pending.length])

  if (pending.length === 0) return null

  const resolve = async (pairing: LocalAdminPairing, decision: "allow" | "approve" | "reject") => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    setResolvingId(pairing.pairing_id)
    try {
      await bridge.pairings.resolve({
        pairingId: pairing.pairing_id,
        decision,
        sasCode: decision === "approve" ? (pairing.sas_code ?? undefined) : undefined,
      })
      if (decision === "allow") toast.message(t("desktop.sasAllowed"))
      else if (decision === "approve") toast.success(t("desktop.sasApproved"))
      else toast.success(t("desktop.sasRejected"))
      await refreshDesktopState?.()
      onResolved?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setResolvingId(null)
    }
  }

  return (
    <div className="space-y-3 py-3">
      {pending.map((item) => {
        const remaining = Math.max(0, Math.ceil((Date.parse(item.expires_at) - nowMs) / 1000))
        const busy = resolvingId === item.pairing_id
        const isCollaborator = item.role === "collaborator"
        const isLanPairing = item.surface === "lan" || item.profile_id === "__lan__"
        const requesterDetail =
          item.requester_display_name?.trim() && item.requester_email?.trim()
            ? `${item.requester_display_name.trim()} (${item.requester_email.trim()})`
            : item.requester_display_name?.trim() || item.requester_email?.trim() || null
        return (
          <div
            key={item.pairing_id}
            data-pairing-role={isCollaborator ? "collaborator" : "owner"}
            className="space-y-3 rounded-xl bg-background/70 p-3.5 ring-1 ring-border/70"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate text-sm font-medium text-foreground">{item.client_label}</p>
                  {isLanPairing && (
                    <Badge variant="outline">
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
                {isCollaborator && requesterDetail && (
                  <p className="truncate text-xs text-foreground/85">
                    {t("desktop.sasCollaboratorRequester")}
                    {locale === "zh-CN" ? "：" : ": "}
                    {requesterDetail}
                  </p>
                )}
                <p className="text-xs text-muted-foreground tabular-nums">
                  {formatPlatformName(item.platform)} · {t("desktop.sasExpiresIn", { seconds: remaining })}
                </p>
              </div>
              {item.status === "pending_reveal" && (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                  {t("desktop.sasExchanging")}
                </span>
              )}
            </div>

            {item.status === "awaiting_approval" && (
              <div className="rounded-lg bg-card px-4 py-3 text-center">
                <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  {t("devices.sasCodeLabel")}
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold tracking-widest text-foreground tabular-nums select-all">
                  {item.sas_code ?? "----"}
                </p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={resolvingId !== null}
                onClick={() => void resolve(item, "reject")}
              >
                <ShieldXIcon className="size-3.5" />
                {t("desktop.sasReject")}
              </Button>
              {item.status === "awaiting_allow" && (
                <Button
                  type="button"
                  size="xs"
                  disabled={resolvingId !== null}
                  onClick={() => void resolve(item, "allow")}
                >
                  {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <ShieldCheckIcon className="size-3.5" />}
                  {isCollaborator ? t("desktop.sasAllowCollaborator") : t("desktop.sasAllow")}
                </Button>
              )}
              {item.status === "awaiting_approval" && (
                <Button
                  type="button"
                  size="xs"
                  disabled={resolvingId !== null}
                  onClick={() => void resolve(item, "approve")}
                >
                  {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <ShieldCheckIcon className="size-3.5" />}
                  {isCollaborator ? t("desktop.sasApproveCollaborator") : t("desktop.sasApprove")}
                </Button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
