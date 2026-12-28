"use client"

import Link from "next/link"
import { useState } from "react"
import { LoaderCircleIcon, TerminalIcon } from "lucide-react"
import { toast } from "sonner"
import { useI18n } from "@/components/i18n-provider"
import { Button, buttonVariants } from "@/components/ui/button"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"
import { cliBlock, installCli, type CliBlock } from "@/lib/orches/access"

type Props = { device?: DeviceRecord; reason?: CliBlock; mention?: boolean }

export function CliGuide({ device, reason = cliBlock(device), mention }: Props) {
  const { t } = useI18n()
  const bench = useOptionalWorkbench()
  const [pending, setPending] = useState(false)
  const manager = bench?.tunnelManager
  async function install() {
    if (pending || !manager || !device || reason !== "install") return
    setPending(true)
    try {
      const result = await installCli(manager, device)
      if (result.installed) bench?.setOrchesCliInstalled(device.id, true)
      if (result.error) toast.error(t(result.error))
      else toast.success(t("orches.cliReady", { device: device.name }))
    } finally {
      setPending(false)
    }
  }
  if (!reason) return null
  const hint = reason === "offline"
    ? t(device?.orches_cli_installed ? "group.offline" : "orches.remoteOffline")
    : reason === "shared" ? t("orches.askOwner") : t("orches.missing")
  const action = reason === "install" && (
    <Button type="button" size="sm" disabled={!manager || pending} onClick={install}>
      {pending && <LoaderCircleIcon className="animate-spin" />}
      {t(pending ? "orches.remoteInstalling" : mention ? "orches.remoteInstallBtn" : "orches.installShort")}
    </Button>
  )
  if (!mention) return (
    <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>{hint}</span>{action}
    </div>
  )
  return (
    <div className="aa-dock-entry absolute inset-x-4 bottom-full z-30 -mb-px space-y-2 rounded-t-2xl border border-b-0 border-input bg-card p-4 text-sm sm:inset-x-6" role="region" aria-label={t("orches.installCardTitle")}>
      <div className="flex items-center gap-2 font-medium">
        <TerminalIcon className="size-4 shrink-0" />{t("orches.installCardTitle")}
      </div>
      <p className="text-muted-foreground">{t("orches.mentionHint")}</p>
      {reason !== "install" ? <p>{hint}</p> : (
        <div className="flex items-center gap-2">
          {action}
          <Link className={buttonVariants({ variant: "ghost", size: "sm" })} href="/orches?settings=orches">
            {t("orches.goSettings")}
          </Link>
        </div>
      )}
    </div>
  )
}
