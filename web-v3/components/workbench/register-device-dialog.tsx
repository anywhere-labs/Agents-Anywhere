"use client"

// Unified Add Device Dialog (Codex / AA v2 UX):
//   - Step 1: Choose how to connect a work machine:
//       1) Agents Anywhere Desktop (recommended — sign in on the machine, appears automatically)
//       2) Connector CLI (servers / SSH — copy login command & enter the 8-char code inline without leaving workbench)
//   - Collapsible headless/scripted registration (`POST /devices/register`) tucked at the bottom of the CLI step.

import { useEffect, useState } from "react"
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  TerminalIcon,
} from "lucide-react"
import { toast } from "sonner"

import { CopyableValue } from "@/components/console/copyable-value"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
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
import { Input } from "@/components/ui/input"
import {
  claimDeviceAuthorization,
  previewDeviceAuthorization,
  registerDevice,
} from "@/lib/api/control-http"
import { formatCrockfordCode8, normalizeCrockfordCode8 } from "@/lib/mesh/pairing"
import { useWorkbench } from "@/lib/state/workbench-context"
import type {
  DeviceAuthPreview,
  DeviceMode,
  DevicePlatform,
  RegisterDeviceResponse,
} from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export const DESKTOP_DOWNLOAD_URL = "https://github.com/anywhere-labs/Agents-Anywhere/releases/latest"

export type RegisterDeviceMethod = "choose" | "desktop" | "cli"

export function RegisterDeviceDialog({
  open,
  onOpenChange,
  initialMethod = "choose",
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialMethod?: RegisterDeviceMethod
}) {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken, refreshDevices } = useWorkbench()

  const [method, setMethod] = useState<RegisterDeviceMethod>(initialMethod)

  useEffect(() => {
    if (open) {
      setMethod(initialMethod)
    }
  }, [open, initialMethod])

  // Inline CLI 8-character Device Flow claim
  const [codeInput, setCodeInput] = useState("")
  const [preview, setPreview] = useState<DeviceAuthPreview | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [claimed, setClaimed] = useState(false)
  const [claimError, setClaimError] = useState<string | null>(null)

  // Headless / scripted pre-registration fallback
  const [mode, setMode] = useState<DeviceMode | null>(null)
  const [name, setName] = useState("")
  const [platform, setPlatform] = useState<DevicePlatform>("linux")
  const [submitting, setSubmitting] = useState(false)
  const [created, setCreated] = useState<RegisterDeviceResponse | null>(null)

  const serverUrl = activeAccount?.serverUrl ?? ""
  const loginCommand = serverUrl
    ? `aa-connector login --server ${serverUrl}`
    : "aa-connector login"

  const normalized = normalizeCrockfordCode8(codeInput)
  const formatted = normalized ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : null

  const resetAll = () => {
    setMethod("choose")
    setCodeInput("")
    setPreview(null)
    setLoadingPreview(false)
    setClaiming(false)
    setClaimed(false)
    setClaimError(null)
    setMode(null)
    setName("")
    setCreated(null)
    setSubmitting(false)
  }

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) resetAll()
    onOpenChange(nextOpen)
  }

  const handlePreviewCode = async (userCode: string) => {
    if (!activeAccount) return
    setLoadingPreview(true)
    setClaimError(null)
    setPreview(null)
    try {
      const token = await getFreshAccessToken()
      const res = await previewDeviceAuthorization(activeAccount.serverUrl, token, userCode)
      setPreview(res)
      setCodeInput(formatCrockfordCode8(userCode) ?? userCode)
    } catch (err) {
      setClaimError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingPreview(false)
    }
  }

  const handleClaimCode = async () => {
    if (!activeAccount || !preview || !formatted) return
    setClaiming(true)
    setClaimError(null)
    try {
      const token = await getFreshAccessToken()
      await claimDeviceAuthorization(activeAccount.serverUrl, token, formatted)
      setClaimed(true)
      toast.success(t("claim.success"))
      void refreshDevices().catch(() => undefined)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setClaimError(msg)
      toast.error(msg)
    } finally {
      setClaiming(false)
    }
  }

  const handleCreateHeadless = async () => {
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

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2">
            {method !== "choose" && !created && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("devices.addBack")}
                onClick={() => {
                  setMethod("choose")
                  setClaimError(null)
                }}
              >
                <ArrowLeftIcon className="size-4" />
              </Button>
            )}
            <DialogTitle>{t("devices.addTitle")}</DialogTitle>
          </div>
          {method === "choose" && <DialogDescription>{t("devices.addDesc")}</DialogDescription>}
        </DialogHeader>

        {created ? (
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
            <DialogFooter>
              <Button onClick={() => handleClose(false)}>{t("common.close")}</Button>
            </DialogFooter>
          </div>
        ) : method === "choose" ? (
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => setMethod("desktop")}
              className="flex w-full items-start gap-3.5 rounded-2xl border border-border bg-card p-4 text-left transition-colors hover:bg-surface-hover"
            >
              <LaptopIcon className="mt-0.5 size-5 shrink-0 text-foreground" />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block text-sm font-medium text-foreground">
                  {t("devices.addDesktopTitle")}
                </span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  {t("devices.addDesktopDesc")}
                </span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => setMethod("cli")}
              className="flex w-full items-start gap-3.5 rounded-2xl border border-border bg-card p-4 text-left transition-colors hover:bg-surface-hover"
            >
              <TerminalIcon className="mt-0.5 size-5 shrink-0 text-foreground" />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block text-sm font-medium text-foreground">
                  {t("devices.addCliTitle")}
                </span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  {t("devices.addCliDesc")}
                </span>
              </span>
            </button>
          </div>
        ) : method === "desktop" ? (
          <div className="space-y-4">
            <ol className="space-y-2.5 rounded-2xl bg-background p-4 text-sm text-foreground">
              <li className="flex gap-2.5">
                <span className="font-mono text-xs font-medium text-muted-foreground">1.</span>
                <span>{t("devices.addDesktopStep1")}</span>
              </li>
              <li className="flex gap-2.5">
                <span className="font-mono text-xs font-medium text-muted-foreground">2.</span>
                <span>{t("devices.addDesktopStep2")}</span>
              </li>
            </ol>
            <DialogFooter>
              <Button variant="outline" onClick={() => handleClose(false)}>
                {t("common.close")}
              </Button>
              <Button
                nativeButton={false}
                render={
                  <a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer" />
                }
              >
                <ExternalLinkIcon className="size-4" />
                {t("devices.addDesktopDownload")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t("devices.addCliStep1")}</p>
              <CopyableValue
                label="Connector CLI"
                value={loginCommand}
                copyLabel={t("common.copy")}
                copyFailedLabel={t("common.copyFailed")}
              />
            </div>

            {claimed ? (
              <div className="space-y-3 rounded-2xl bg-background p-5 text-center">
                <CheckCircle2Icon className="mx-auto size-7 text-success" />
                <p className="text-sm font-medium text-foreground">{t("claim.successTitle")}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("devices.addCliAfterClaim")}
                </p>
              </div>
            ) : (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (preview && formatted) void handleClaimCode()
                  else if (formatted) void handlePreviewCode(formatted)
                }}
              >
                <Field
                  label={t("devices.addCliStep2")}
                  htmlFor="add-device-code"
                  error={claimError ?? undefined}
                >
                  <div className="flex items-center gap-2">
                    <Input
                      id="add-device-code"
                      autoComplete="off"
                      autoCapitalize="characters"
                      spellCheck={false}
                      placeholder="XXXX-XXXX"
                      className="text-center font-mono text-base tracking-widest"
                      value={codeInput}
                      onChange={(e) => {
                        setCodeInput(e.target.value.toUpperCase())
                        setPreview(null)
                        setClaimError(null)
                      }}
                      onBlur={() => {
                        if (formatted) setCodeInput(formatted)
                      }}
                    />
                    {!preview ? (
                      <Button
                        type="submit"
                        disabled={!formatted || loadingPreview}
                        className="shrink-0"
                      >
                        {loadingPreview ? (
                          <LoaderCircleIcon className="size-4 animate-spin" />
                        ) : (
                          <KeyRoundIcon className="size-4" />
                        )}
                        {t("claim.continue")}
                      </Button>
                    ) : (
                      <Button type="submit" disabled={claiming} className="shrink-0">
                        {claiming && <LoaderCircleIcon className="size-4 animate-spin" />}
                        {t("claim.approve")}
                      </Button>
                    )}
                  </div>
                </Field>

                {preview && (
                  <div className="space-y-2.5 rounded-2xl bg-background p-3.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{t("claim.accessLevel")}</span>
                      <Badge variant={preview.access_level === "full" ? "destructive" : "secondary"}>
                        {preview.access_level === "full"
                          ? t("claim.levelFull")
                          : t("claim.levelDevice")}
                      </Badge>
                    </div>
                    {preview.client_label && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">{t("claim.sourceLabel")}</span>
                        <span className="truncate font-medium text-foreground">
                          {preview.client_label}
                        </span>
                      </div>
                    )}
                    <div className="flex items-start gap-2 border-t border-border pt-2 text-muted-foreground">
                      {preview.access_level === "full" ? (
                        <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                      ) : (
                        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
                      )}
                      <span>
                        {preview.access_level === "full"
                          ? t("claim.levelFullWarn")
                          : t("claim.levelDeviceHint")}
                      </span>
                    </div>
                  </div>
                )}
              </form>
            )}

            {/* Collapsible headless / scripted registration fallback */}
            <details className="rounded-2xl bg-background px-4 py-3 text-sm">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                {t("devices.registerHeadlessTitle")}
              </summary>
              <div className="mt-3 space-y-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    aria-pressed={mode === "encrypted"}
                    onClick={() => setMode("encrypted")}
                    className={cn(
                      "flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors",
                      mode === "encrypted"
                        ? "border-foreground bg-surface-raised text-foreground"
                        : "border-border bg-card text-muted-foreground hover:bg-surface-hover"
                    )}
                  >
                    <LockIcon className="size-3.5 shrink-0" />
                    {t("devices.modeEncrypted")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "normal"}
                    onClick={() => setMode("normal")}
                    className={cn(
                      "flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors",
                      mode === "normal"
                        ? "border-foreground bg-surface-raised text-foreground"
                        : "border-border bg-card text-muted-foreground hover:bg-surface-hover"
                    )}
                  >
                    <ShieldOffIcon className="size-3.5 shrink-0" />
                    {t("devices.modeNormal")}
                  </button>
                </div>
                <Field label={t("devices.deviceName")}>
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="linux-build-box"
                  />
                </Field>
                <Field label={t("devices.platform")}>
                  <DropdownSelect
                    value={platform}
                    label={t("devices.platform")}
                    onChange={setPlatform}
                    options={[
                      { value: "linux", label: "Linux" },
                      { value: "macos", label: "macOS" },
                      { value: "windows", label: "Windows" },
                    ]}
                  />
                </Field>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!name.trim() || !mode || submitting}
                  onClick={() => void handleCreateHeadless()}
                >
                  {submitting ? t("common.loading") : t("common.create")}
                </Button>
              </div>
            </details>

            <DialogFooter>
              <Button variant={claimed ? "default" : "outline"} onClick={() => handleClose(false)}>
                {t("common.close")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
