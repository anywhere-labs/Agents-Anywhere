"use client"

// Clean user-facing Desktop modals mounted globally in `WorkbenchShell`:
//   1. Post-login remote-access enrollment modal: asks whether other devices may control
//      this computer, and if so whether to use end-to-end encryption or standard mode.
//   2. Lock-conflict recovery modal: shown only when another Connector process holds the
//      same data directory.

import { useCallback, useEffect, useId, useState, type FormEvent } from "react"
import { AlertTriangleIcon, CloudIcon, LoaderCircleIcon, LockIcon } from "lucide-react"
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
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { DeviceColorSwatchGroup, resolveDeviceColor } from "@/components/workbench/device-status"
import { getDesktopBridge, type DesktopOwnershipMode } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isImeComposing } from "@/lib/ui/ime"
import type { DeviceMode } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceInfoCache } from "@/lib/workbench/device-info"

export interface EnrollmentGateInput {
  suppressed: boolean
  settingsLoaded: boolean
  ownership: DesktopOwnershipMode
  loggedIn: boolean
  enrolled: boolean
  profileKey: string | null
  localOnlyProfiles: readonly string[]
  dismissedKey: string | null
}

/** Decide whether the post-login remote-control setup modal should be open. */
export function shouldShowDesktopEnrollmentDialog(input: EnrollmentGateInput): boolean {
  if (input.suppressed || !input.settingsLoaded) return false
  if (input.ownership !== "managed" && input.ownership !== "attached") return false
  if (!input.loggedIn || input.enrolled) return false
  if (input.profileKey && input.localOnlyProfiles.includes(input.profileKey)) return false
  if (input.profileKey && input.dismissedKey === input.profileKey) return false
  return true
}

export function DeviceEnrollmentDialog({ suppressed = false }: { suppressed?: boolean }) {
  const { t } = useI18n()
  const {
    desktopState,
    devices,
    preferences,
    tunnelManager,
    updateDeviceAppearance,
    refreshDesktopState,
    refreshDevices,
  } = useWorkbench()
  const encryptedId = useId()
  const normalId = useId()
  const enrollNameId = useId()

  const bridge = getDesktopBridge()
  const status = desktopState?.status ?? null
  const ownership: DesktopOwnershipMode = desktopState?.ownership ?? "stopped"
  const conflict = desktopState?.conflict ?? null
  const localConn = desktopState?.localConnection ?? null

  const loggedIn = Boolean(status?.logged_in)
  const enrolled = Boolean(status?.mode)
  const activeProfileId = status?.active_profile_id ?? null
  const profileKey = activeProfileId ?? status?.user?.id ?? null

  const localDevice = devices.find((d) => d.is_local) ?? null
  const localId = localDevice?.id ?? localConn?.deviceId ?? null
  const initialName = localDevice?.name || status?.device_name || ""
  const resolvedLocalColor = resolveDeviceColor(
    localId ?? "local",
    localDevice?.color ?? status?.device_color ?? (localId ? preferences.deviceColors?.[localId] : null)
  )

  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [localOnlyProfiles, setLocalOnlyProfiles] = useState<string[]>([])
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const [choice, setChoice] = useState<DeviceMode | null>(null)
  const [draftName, setDraftName] = useState(initialName)
  const [draftColorId, setDraftColorId] = useState(resolvedLocalColor.id)
  const [nameEdited, setNameEdited] = useState(false)
  const [colorEdited, setColorEdited] = useState(false)
  const [busy, setBusy] = useState<"enroll" | "localOnly" | "conflict" | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (!nameEdited && initialName && draftName !== initialName) {
    setDraftName(initialName)
  }
  if (!colorEdited && draftColorId !== resolvedLocalColor.id) {
    setDraftColorId(resolvedLocalColor.id)
  }
  const activeEnrollColor = resolveDeviceColor(localId ?? "local", draftColorId)

  const syncSettings = useCallback(async () => {
    if (!bridge) return
    try {
      const settings = await bridge.settings.get()
      setLocalOnlyProfiles(Array.isArray(settings.localOnlyProfiles) ? settings.localOnlyProfiles : [])
    } catch {
      // Keep prior state; allow modal gating to proceed without silently dropping local-only choices.
    } finally {
      setSettingsLoaded(true)
    }
  }, [bridge])

  // Load persisted localOnlyProfiles on mount and refresh whenever a blocking modal (e.g. Settings) closes.
  useEffect(() => {
    if (!bridge || suppressed) return
    void syncSettings()
  }, [bridge, suppressed, syncSettings])

  // Reset per-account selection state when signing out or switching accounts.
  const [trackedProfileKey, setTrackedProfileKey] = useState<string | null>(profileKey)
  if (profileKey !== trackedProfileKey) {
    setTrackedProfileKey(profileKey)
    setChoice(null)
    setError(null)
    setDismissedKey(null)
    setNameEdited(false)
    setColorEdited(false)
  }

  if (!bridge) return null

  const showConflictDialog = !suppressed && ownership === "conflict" && Boolean(conflict)
  const showEnrollmentDialog =
    !showConflictDialog &&
    shouldShowDesktopEnrollmentDialog({
      suppressed,
      settingsLoaded,
      ownership,
      loggedIn,
      enrolled,
      profileKey,
      localOnlyProfiles,
      dismissedKey,
    })

  const resolveConflict = async (action: "replace" | "retry") => {
    setBusy("conflict")
    setError(null)
    try {
      await bridge.connector.resolveConflict(action)
      await refreshDesktopState()
      await refreshDevices()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      toast.error(message)
    } finally {
      setBusy(null)
    }
  }

  const persistDraftIdentity = async () => {
    if (!localId) return
    const trimmed = draftName.trim()
    const shouldSaveName = Boolean(trimmed && trimmed !== initialName)
    const shouldSaveColor = Boolean(colorEdited || !(localDevice?.color ?? status?.device_color))
    if (!shouldSaveName && !shouldSaveColor) return
    await updateDeviceAppearance(localId, {
      ...(shouldSaveName ? { name: trimmed } : {}),
      ...(shouldSaveColor ? { color: draftColorId } : {}),
    })
  }

  const handleStayLocalOnly = async () => {
    setBusy("localOnly")
    setError(null)
    try {
      await persistDraftIdentity().catch(() => undefined)
      if (activeProfileId) {
        const next = [...new Set([...localOnlyProfiles, activeProfileId])]
        if (bridge.settings.update) {
          await bridge.settings.update({ localOnlyProfiles: next })
        }
        setLocalOnlyProfiles(next)
      }
      if (profileKey) setDismissedKey(profileKey)
      toast.success(t("desktop.stayLocalOnlyDone"))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      toast.error(message)
    } finally {
      setBusy(null)
    }
  }

  const handleEnrollSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!choice || busy !== null) return
    setBusy("enroll")
    setError(null)
    try {
      await persistDraftIdentity()
      if (activeProfileId && localOnlyProfiles.includes(activeProfileId)) {
        const next = localOnlyProfiles.filter((id) => id !== activeProfileId)
        if (bridge.settings.update) {
          await bridge.settings.update({ localOnlyProfiles: next })
        }
        setLocalOnlyProfiles(next)
      }
      if (localConn?.deviceId && tunnelManager) {
        await tunnelManager.closeDevice(localConn.deviceId).catch(() => undefined)
      }
      await bridge.auth.enrollOnline(choice)
      await refreshDesktopState()
      void refreshDevices()
      const currentLocalId = localConn?.deviceId
      const localDev = currentLocalId ? devices.find((d) => d.id === currentLocalId) : null
      if (tunnelManager && localDev && localDev.presence === "online") {
        void deviceInfoCache.load(tunnelManager, localDev, true)
      }
      setChoice(null)
      toast.success(t("desktop.enrollDone"))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
    } finally {
      setBusy(null)
    }
  }

  if (showConflictDialog && conflict) {
    return (
      <Dialog open onOpenChange={() => undefined}>
        <DialogContent showCloseButton={false} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-lg font-semibold tracking-tight">
              <AlertTriangleIcon className="size-5 shrink-0 text-destructive" />
              {t("desktop.conflictTitle")}
            </DialogTitle>
            <DialogDescription>{conflict.message}</DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void resolveConflict("retry")}
            >
              {t("desktop.conflictRetry")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy !== null}
              onClick={() => void resolveConflict("replace")}
            >
              {busy === "conflict" && <LoaderCircleIcon className="size-4 animate-spin" />}
              {t("desktop.conflictReplace")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  if (!showEnrollmentDialog) return null

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && busy === null && profileKey) {
          setDismissedKey(profileKey)
        }
      }}
    >
      <DialogContent className="sm:max-w-[28rem]">
        <DialogHeader className="pr-8">
          <DialogTitle className="text-lg font-semibold tracking-tight">
            {t("desktop.enrollTitle")}
          </DialogTitle>
          <DialogDescription>{t("desktop.enrollDesc")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleEnrollSubmit(e)} className="flex flex-col gap-5">
          {localId && (
            <div className="space-y-3 rounded-2xl bg-background/60 p-4 ring-1 ring-border/70">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={enrollNameId} className="text-xs font-medium text-foreground">
                  {t("desktop.enrollIdentityLabel")}
                </label>
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className={cn("size-2 rounded-full", activeEnrollColor.dotClass)} aria-hidden="true" />
                  {t(activeEnrollColor.labelKey)}
                </span>
              </div>
              <Input
                id={enrollNameId}
                name="enroll_device_name"
                value={draftName}
                maxLength={128}
                disabled={busy !== null}
                placeholder={t("onboarding.identityNamePlaceholder")}
                autoComplete="off"
                onChange={(e) => {
                  setDraftName(e.target.value)
                  setNameEdited(true)
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === "Enter" && !choice) {
                    e.preventDefault()
                  }
                }}
              />
              <DeviceColorSwatchGroup
                value={activeEnrollColor.id}
                size="compact"
                disabled={busy !== null}
                ariaLabel={t("device.color")}
                onChange={(colorId) => {
                  setDraftColorId(colorId)
                  setColorEdited(true)
                }}
              />
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {t("desktop.enrollIdentityHint")}
              </p>
            </div>
          )}

          <fieldset className="m-0 border-0 p-0">
            <legend className="sr-only">{t("desktop.enrollModeLegend")}</legend>
            <RadioGroup
              value={choice ?? ""}
              onValueChange={(value) => {
                if (value === "encrypted" || value === "normal") {
                  setChoice(value)
                  setError(null)
                }
              }}
              className="gap-2.5"
            >
              <label
                htmlFor={encryptedId}
                className={cn(
                  "flex cursor-pointer items-start gap-3.5 rounded-2xl p-4 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
                  choice === "encrypted"
                    ? "bg-secondary/80 ring-2 ring-foreground"
                    : "bg-background/60 ring-1 ring-border/70 hover:bg-surface-hover"
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors",
                    choice === "encrypted" ? "bg-success/15 text-success" : "bg-secondary text-success"
                  )}
                >
                  <LockIcon className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {t("desktop.enrollEncryptedTitle")}
                    </span>
                    <Badge variant="secondary" className="h-5 px-1.5 text-[11px] font-medium">
                      {t("desktop.enrollRecommended")}
                    </Badge>
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                    {t("desktop.enrollEncryptedDesc")}
                  </span>
                </span>
                <RadioGroupItem
                  id={encryptedId}
                  value="encrypted"
                  disabled={busy !== null}
                  className="mt-1 shrink-0"
                />
              </label>

              <label
                htmlFor={normalId}
                className={cn(
                  "flex cursor-pointer items-start gap-3.5 rounded-2xl p-4 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
                  choice === "normal"
                    ? "bg-secondary/80 ring-2 ring-foreground"
                    : "bg-background/60 ring-1 ring-border/70 hover:bg-surface-hover"
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors",
                    choice === "normal"
                      ? "bg-foreground/10 text-foreground"
                      : "bg-secondary text-muted-foreground"
                  )}
                >
                  <CloudIcon className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">
                    {t("desktop.enrollNormalTitle")}
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                    {t("desktop.enrollNormalDesc")}
                  </span>
                </span>
                <RadioGroupItem
                  id={normalId}
                  value="normal"
                  disabled={busy !== null}
                  className="mt-1 shrink-0"
                />
              </label>
            </RadioGroup>
          </fieldset>

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              disabled={busy !== null}
              onClick={() => void handleStayLocalOnly()}
            >
              {busy === "localOnly" && <LoaderCircleIcon className="size-4 animate-spin" />}
              {t("desktop.stayLocalOnly")}
            </Button>
            <Button type="submit" disabled={!choice || busy !== null}>
              {busy === "enroll" && <LoaderCircleIcon className="size-4 animate-spin" />}
              {t("desktop.enrollConfirm")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
