"use client"

// Add a work device (v3 RFC 8628 Device Flow first, explicit mode choice with no preselected default):
// 1. Primary flow: run `aa-connector serve`, `aa-connector login --server <url>` -> approve at `/claim`,
//    then `aa-connector online --mode <encrypted|normal>`.
// 2. Optional collapsible headless/scripted registration (`POST /devices/register`).
import Link from "next/link"
import { useState } from "react"
import { ExternalLinkIcon, LockIcon, ShieldOffIcon } from "lucide-react"
import { toast } from "sonner"

import { CopyableValue } from "@/components/console/copyable-value"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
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
import { Input } from "@/components/ui/input"
import { registerDevice } from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceMode, DevicePlatform, RegisterDeviceResponse } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export function RegisterDeviceDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken, refreshDevices } = useWorkbench()

  const [mode, setMode] = useState<DeviceMode | null>(null)
  const [name, setName] = useState("")
  const [platform, setPlatform] = useState<DevicePlatform>("macos")
  const [submitting, setSubmitting] = useState(false)
  const [created, setCreated] = useState<RegisterDeviceResponse | null>(null)

  const serverUrl = activeAccount?.serverUrl ?? ""
  const cliCommand = mode
    ? [
        "aa-connector serve &",
        serverUrl ? `aa-connector login --server ${serverUrl}` : "aa-connector login",
        `aa-connector online --mode ${mode}`,
      ].join("\n")
    : ""

  const handleCreate = async () => {
    if (!activeAccount || !name.trim() || !mode) return
    setSubmitting(true)
    try {
      const token = await getFreshAccessToken()
      const res = await registerDevice(activeAccount.serverUrl, token, {
        name: name.trim(),
        platform,
        mode_hint: mode,
      })
      setCreated(res)
      void refreshDevices().catch(() => undefined)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) {
      setCreated(null)
      setName("")
      setMode(null)
    }
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("devices.register")}</DialogTitle>
          <DialogDescription>{t("devices.registerFlowDesc")}</DialogDescription>
        </DialogHeader>

        {!created ? (
          <div className="space-y-4">
            {/* Explicit mode selection (spec §1.9: no silent default) */}
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t("devices.registerChooseMode")}</p>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <button
                  type="button"
                  aria-pressed={mode === "encrypted"}
                  onClick={() => setMode("encrypted")}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-2xl border p-3.5 text-left transition-colors",
                    mode === "encrypted"
                      ? "border-foreground bg-surface-raised"
                      : "border-border bg-card hover:bg-surface-hover"
                  )}
                >
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <LockIcon className="size-4" />
                    {t("devices.modeEncrypted")}
                  </span>
                  <span className="text-xs text-muted-foreground">{t("desktop.enrollEncryptedDesc")}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={mode === "normal"}
                  onClick={() => setMode("normal")}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-2xl border p-3.5 text-left transition-colors",
                    mode === "normal"
                      ? "border-foreground bg-surface-raised"
                      : "border-border bg-card hover:bg-surface-hover"
                  )}
                >
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <ShieldOffIcon className="size-4" />
                    {t("devices.modeNormal")}
                  </span>
                  <span className="text-xs text-muted-foreground">{t("desktop.enrollNormalDesc")}</span>
                </button>
              </div>
            </div>

            {/* Primary v3 RFC 8628 Device Flow CLI snippet */}
            {mode && (
              <div className="space-y-3 rounded-2xl bg-card p-4">
                <p className="text-xs font-medium text-foreground">{t("devices.registerFlowTitle")}</p>
                <CopyableValue
                  label="Connector CLI"
                  value={cliCommand}
                  copyLabel={t("common.copy")}
                  copyFailedLabel={t("common.copyFailed")}
                />
                <div className="flex items-center justify-end">
                  <Button
                    variant="outline"
                    size="xs"
                    nativeButton={false}
                    render={<Link href="/claim" onClick={() => handleClose(false)} />}
                  >
                    <ExternalLinkIcon className="size-3.5" />
                    {t("devices.registerOpenClaim")}
                  </Button>
                </div>
              </div>
            )}

            {/* Collapsible headless / scripted registration fallback */}
            <details className="rounded-2xl bg-card px-4 py-3 text-sm">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                {t("devices.registerHeadlessTitle")}
              </summary>
              <div className="mt-3 space-y-3">
                <Field label={t("devices.deviceName")} hint={t("devices.registerNotice")}>
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="MacBook Pro"
                  />
                </Field>
                <Field label={t("devices.platform")}>
                  <DropdownSelect
                    value={platform}
                    label={t("devices.platform")}
                    onChange={setPlatform}
                    options={[
                      { value: "macos", label: "macOS" },
                      { value: "linux", label: "Linux" },
                      { value: "windows", label: "Windows" },
                    ]}
                  />
                </Field>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!name.trim() || !mode || submitting}
                  onClick={() => void handleCreate()}
                >
                  {submitting ? t("common.loading") : t("common.create")}
                </Button>
              </div>
            </details>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-warning">{t("devices.secretOnce")}</p>
            <CopyableValue
              label="Device ID"
              value={created.device.id}
              copyLabel={t("common.copy")}
              copyFailedLabel={t("common.copyFailed")}
            />
            <CopyableValue
              label="Device Secret"
              value={created.device_secret}
              copyLabel={t("common.copy")}
              copyFailedLabel={t("common.copyFailed")}
            />
          </div>
        )}

        <DialogFooter>
          <Button variant={created ? "default" : "outline"} onClick={() => handleClose(false)}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
