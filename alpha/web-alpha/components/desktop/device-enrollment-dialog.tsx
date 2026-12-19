"use client"

// Clean user-facing Desktop modals mounted globally in `WorkbenchShell`:
//   1. Post-login remote-access enrollment modal: asks whether other devices may control
//      this computer, and if so whether to use end-to-end encryption or standard mode.
//   2. Lock-conflict recovery modal: shown only when another Connector process holds the
//      same data directory.

import { useEffect, useId, useMemo, useState, type FormEvent } from "react"
import { AlertTriangleIcon, CheckIcon, LoaderCircleIcon, LockIcon, MinusIcon } from "lucide-react"
import { toast } from "sonner"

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
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { DeviceColorSwatchGroup, resolveDeviceColor } from "@/components/workbench/device-status"
import { MobileLoginQrDialog } from "@/components/workbench/mobile-login-qr-dialog"
import { TelemetryDisclosure } from "@/components/workbench/telemetry-disclosure"
import { isOfficialCloudServer } from "@/lib/cli-commands"
import { getDesktopBridge, type DesktopOwnershipMode } from "@/lib/platform/desktop"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceMode } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceInfoCache, useDevice } from "@/lib/workbench/device-info"
import { isPlaceholderDeviceName, resolveSuggestedDeviceName } from "@/lib/workbench/device-name"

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

/** Persist the enrollment dialog's telemetry choice to the local Connector (or device RPC fallback). */
export async function persistEnrollmentTelemetry(input: {
  enabled: boolean
  envDisabled: boolean
  setTelemetry?: (enabled: boolean) => Promise<unknown>
  updateDeviceSettings?: (patch: { telemetry_enabled: boolean }) => Promise<unknown>
}): Promise<void> {
  if (input.envDisabled) return
  if (input.setTelemetry) {
    await input.setTelemetry(input.enabled).catch(() => undefined)
    return
  }
  if (input.updateDeviceSettings) {
    await input.updateDeviceSettings({ telemetry_enabled: input.enabled }).catch(() => undefined)
  }
}

export function DeviceEnrollmentDialog({
  suppressed = false,
  skipIdentityRow = false,
}: {
  suppressed?: boolean
  /** True when the user already configured device name & color during Onboarding Slide 4. */
  skipIdentityRow?: boolean
}) {
  const { t } = useI18n()
  const {
    activeAccount,
    desktopState,
    devices,
    preferences,
    tunnelManager,
    refreshDesktopState,
    refreshDevices,
    updateDeviceAppearance,
  } = useWorkbench()
  const { offlineProvidersMergedCount, dismissOfflineProvidersMergedNotice } = useAssistant()
  const encryptedId = useId()
  const normalId = useId()
  const deviceNameInputId = useId()
  const telemetrySwitchId = useId()

  const bridge = getDesktopBridge()
  const status = desktopState?.status ?? null
  const ownership: DesktopOwnershipMode = desktopState?.ownership ?? "stopped"
  const conflict = desktopState?.conflict ?? null
  const localConn = desktopState?.localConnection ?? null

  const loggedIn = Boolean(status?.logged_in)
  const enrolled = Boolean(status?.mode)
  const activeProfileId = status?.active_profile_id ?? null
  const profileKey = activeProfileId ?? status?.user?.id ?? null

  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [localOnlyProfiles, setLocalOnlyProfiles] = useState<string[]>([])
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const [choice, setChoice] = useState<DeviceMode | null>(null)
  const [busy, setBusy] = useState<"enroll" | "localOnly" | "conflict" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [postEnrollQrDeviceName, setPostEnrollQrDeviceName] = useState<string | null>(null)

  const localDevice = useMemo(
    () =>
      devices.find((d) => d.is_local || (localConn?.deviceId ? d.id === localConn.deviceId : false)) ??
      null,
    [devices, localConn?.deviceId]
  )
  const localDeviceId = localDevice?.id ?? localConn?.deviceId ?? ""
  const { info: localDeviceInfo } = useDevice(localDeviceId || undefined)
  const suggestedName = useMemo(
    () =>
      resolveSuggestedDeviceName({
        persistedName: localDeviceInfo.settings?.device_name,
        statusDeviceName: localDeviceInfo.status?.device_name,
        hostname: localDeviceInfo.status?.hostname,
        fallbackDeviceName: localDevice?.name,
      }),
    [
      localDevice?.name,
      localDeviceInfo.settings?.device_name,
      localDeviceInfo.status?.device_name,
      localDeviceInfo.status?.hostname,
    ]
  )
  const resolvedLocalColor = useMemo(
    () =>
      resolveDeviceColor(
        localDeviceId || "local",
        localDevice?.color ??
          localDeviceInfo.settings?.device_color ??
          (localDeviceId ? preferences.deviceColors?.[localDeviceId] : null)
      ),
    [localDevice?.color, localDeviceId, localDeviceInfo.settings?.device_color, preferences.deviceColors]
  )
  const [draftName, setDraftName] = useState(suggestedName)
  const [draftColorId, setDraftColorId] = useState(resolvedLocalColor.id)
  const [nameDirty, setNameDirty] = useState(false)
  const [colorDirty, setColorDirty] = useState(false)
  const telemetryEnvDisabled = Boolean(status?.telemetry_env_disabled)
  const persistedTelemetryEnabled = status?.telemetry_enabled ?? true
  const [draftTelemetryEnabled, setDraftTelemetryEnabled] = useState<boolean>(persistedTelemetryEnabled)
  const [telemetryDirty, setTelemetryDirty] = useState(false)
  if (!nameDirty && suggestedName && draftName !== suggestedName) {
    setDraftName(suggestedName)
  }
  if (!colorDirty && draftColorId !== resolvedLocalColor.id) {
    setDraftColorId(resolvedLocalColor.id)
  }
  if (!telemetryDirty && draftTelemetryEnabled !== persistedTelemetryEnabled) {
    setDraftTelemetryEnabled(persistedTelemetryEnabled)
  }

  // Load persisted localOnlyProfiles on mount and refresh whenever a blocking modal (e.g. Settings) closes.
  useEffect(() => {
    if (!bridge || suppressed) return
    let cancelled = false
    bridge.settings
      .get()
      .then((settings) => {
        if (cancelled) return
        setLocalOnlyProfiles(Array.isArray(settings.localOnlyProfiles) ? settings.localOnlyProfiles : [])
      })
      .catch(() => {
        // Keep prior state; allow modal gating to proceed without silently dropping local-only choices.
      })
      .finally(() => {
        if (!cancelled) setSettingsLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [bridge, suppressed])

  // Reset per-account selection state when signing out or switching accounts.
  const [trackedProfileKey, setTrackedProfileKey] = useState<string | null>(profileKey)
  if (profileKey !== trackedProfileKey) {
    setTrackedProfileKey(profileKey)
    setChoice(null)
    setError(null)
    setDismissedKey(null)
    setTelemetryDirty(false)
    setDraftTelemetryEnabled(status?.telemetry_enabled ?? true)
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

  const persistTelemetryPreference = async () => {
    await persistEnrollmentTelemetry({
      enabled: draftTelemetryEnabled,
      envDisabled: telemetryEnvDisabled,
      setTelemetry: bridge.connector.setTelemetry,
      updateDeviceSettings:
        tunnelManager && localDevice
          ? (patch) => tunnelManager.updateDeviceSettings(localDevice, patch)
          : undefined,
    })
  }

  const handleStayLocalOnly = async () => {
    setBusy("localOnly")
    setError(null)
    try {
      await persistTelemetryPreference()
      await refreshDesktopState().catch(() => undefined)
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
      await persistTelemetryPreference()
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
      const trimmedName = draftName.trim()
      const displayDeviceName =
        (trimmedName && !isPlaceholderDeviceName(trimmedName) ? trimmedName : null) ??
        suggestedName ??
        localDevice?.name ??
        t("desktop.thisComputer")
      if (!skipIdentityRow && localDeviceId) {
        const shouldSaveName = Boolean(
          trimmedName && !isPlaceholderDeviceName(trimmedName) && (nameDirty || trimmedName !== localDeviceInfo.settings?.device_name)
        )
        const shouldSaveColor = Boolean(colorDirty || draftColorId !== resolvedLocalColor.id)
        if (shouldSaveName || shouldSaveColor) {
          await updateDeviceAppearance(localDeviceId, {
            ...(shouldSaveName ? { name: trimmedName } : {}),
            ...(shouldSaveColor ? { color: draftColorId } : {}),
          }).catch(() => undefined)
        }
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
      dismissOfflineProvidersMergedNotice()
      toast.success(t("desktop.enrollDone"))
      // Seamlessly step into Step 2: Mobile QR login so the user can pick up on their phone right away.
      setPostEnrollQrDeviceName(displayDeviceName)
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
          {offlineProvidersMergedCount > 0 && (
            <p
              role="status"
              className="flex items-center gap-2 rounded-xl bg-success/10 px-3.5 py-2.5 text-xs text-success ring-1 ring-success/25"
            >
              <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t("desktop.enrollProvidersMerged", { count: offlineProvidersMergedCount })}</span>
            </p>
          )}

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

  if (postEnrollQrDeviceName && activeAccount) {
    return (
      <MobileLoginQrDialog
        open
        postEnrollDeviceName={postEnrollQrDeviceName}
        onOpenChange={(open) => {
          if (!open) setPostEnrollQrDeviceName(null)
        }}
      />
    )
  }

  if (!showEnrollmentDialog) return null

  const serverUrl = status?.server_url ?? activeAccount?.serverUrl ?? null
  const officialServer = isOfficialCloudServer(
    serverUrl,
    typeof window !== "undefined" ? window.location.origin : undefined
  )

  const primaryLabel =
    choice === "normal"
      ? t("desktop.enrollConfirmNormal")
      : choice === "encrypted"
        ? t("desktop.enrollConfirmEncrypted")
        : t("desktop.enrollConfirm")

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && busy === null && profileKey) {
          setDismissedKey(profileKey)
        }
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[40rem]">
        <DialogHeader className="pr-8">
          <DialogTitle className="text-lg font-semibold tracking-tight">
            {t("desktop.enrollTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("desktop.enrollDesc")}
            <HelpLearnMoreLink href="/help/security#protection-levels" />
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleEnrollSubmit(e)} className="flex flex-col gap-5">
          {!skipIdentityRow && localDeviceId && (
            <div className="flex flex-col gap-3 rounded-2xl bg-background/60 p-3.5 ring-1 ring-border/70">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <label htmlFor={deviceNameInputId} className="text-xs font-medium text-foreground">
                  {t("desktop.enrollIdentityLabel")}
                </label>
                <p className="text-xs text-muted-foreground">
                  {t("desktop.enrollIdentityHint")}
                </p>
              </div>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <Input
                  id={deviceNameInputId}
                  value={draftName}
                  maxLength={128}
                  disabled={busy !== null}
                  placeholder={t("onboarding.identityNamePlaceholder")}
                  onChange={(e) => {
                    setDraftName(e.target.value)
                    setNameDirty(true)
                  }}
                  className="h-9 sm:w-56"
                />
                <DeviceColorSwatchGroup
                  value={draftColorId}
                  size="compact"
                  ariaLabel={t("onboarding.identityColorLabel")}
                  onChange={(colorId) => {
                    setDraftColorId(colorId)
                    setColorDirty(true)
                  }}
                />
              </div>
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
              className="grid grid-cols-1 gap-3 sm:grid-cols-2"
            >
              {/* Card A: Standard Protection (symmetric peer of End-to-End Encryption, no Recommended badge) */}
              <label
                htmlFor={normalId}
                data-slot="enroll-tier-normal"
                className={cn(
                  "flex cursor-pointer flex-col rounded-2xl p-4 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
                  choice === "normal"
                    ? "bg-secondary/80 ring-2 ring-foreground"
                    : "bg-background/60 ring-1 ring-border/70 hover:bg-surface-hover"
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {t("desktop.enrollNormalTitle")}
                  </span>
                  <RadioGroupItem
                    id={normalId}
                    value="normal"
                    disabled={busy !== null}
                    className="mt-0.5 shrink-0"
                  />
                </div>
                <p className="mt-1.5 min-h-[2.25rem] text-xs leading-relaxed text-muted-foreground">
                  {t("desktop.enrollNormalDesc")}
                </p>

                <div className="mt-3.5 border-t border-border/50 pt-3">
                  <ul className="space-y-1.5 text-xs leading-snug text-foreground">
                    {(
                      [
                        "desktop.enrollNormalBenefit1",
                        "desktop.enrollNormalBenefit2",
                        "desktop.enrollNormalBenefit3",
                      ] as const
                    ).map((key) => (
                      <li key={key} className="flex items-start gap-1.5">
                        <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                        <span>{t(key)}</span>
                      </li>
                    ))}
                  </ul>

                  <ul className="mt-4 space-y-1.5 text-xs leading-snug text-muted-foreground">
                    <li className="flex items-start gap-1.5">
                      <MinusIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <span>{t("desktop.enrollNormalTradeoff1")}</span>
                    </li>
                    {!officialServer && (
                      <li className="flex items-start gap-1.5">
                        <MinusIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                        <span>{t("desktop.enrollNormalTradeoffUnofficial")}</span>
                      </li>
                    )}
                  </ul>
                </div>
              </label>

              {/* Card B: End-to-End Encryption (symmetric structure, no Recommended badge) */}
              <label
                htmlFor={encryptedId}
                data-slot="enroll-tier-encrypted"
                className={cn(
                  "flex cursor-pointer flex-col rounded-2xl p-4 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
                  choice === "encrypted"
                    ? "bg-secondary/80 ring-2 ring-foreground"
                    : "bg-background/60 ring-1 ring-border/70 hover:bg-surface-hover"
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <LockIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                    {t("desktop.enrollEncryptedTitle")}
                  </span>
                  <RadioGroupItem
                    id={encryptedId}
                    value="encrypted"
                    disabled={busy !== null}
                    className="mt-0.5 shrink-0"
                  />
                </div>
                <p className="mt-1.5 min-h-[2.25rem] text-xs leading-relaxed text-muted-foreground">
                  {t("desktop.enrollEncryptedDesc")}
                </p>

                <div className="mt-3.5 border-t border-border/50 pt-3">
                  <ul className="space-y-1.5 text-xs leading-snug text-foreground">
                    {(
                      [
                        "desktop.enrollEncryptedBenefit1",
                        "desktop.enrollEncryptedBenefit2",
                      ] as const
                    ).map((key) => (
                      <li key={key} className="flex items-start gap-1.5">
                        <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                        <span>{t(key)}</span>
                      </li>
                    ))}
                  </ul>

                  <ul className="mt-4 space-y-1.5 text-xs leading-snug text-muted-foreground">
                    {(
                      [
                        "desktop.enrollEncryptedTradeoff1",
                        "desktop.enrollEncryptedTradeoff2",
                      ] as const
                    ).map((key) => (
                      <li key={key} className="flex items-start gap-1.5">
                        <MinusIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                        <span>{t(key)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </label>
            </RadioGroup>
          </fieldset>

          <div
            data-slot="enroll-telemetry-card"
            className="flex flex-col gap-2.5 rounded-2xl bg-background/60 p-3.5 ring-1 ring-border/70"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <label
                  htmlFor={telemetrySwitchId}
                  className="block text-sm font-medium text-foreground"
                >
                  {t("telemetry.title")}
                </label>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {telemetryEnvDisabled
                    ? t("telemetry.envDisabledHint")
                    : t("telemetry.enrollSubtitle")}
                </p>
              </div>
              <Switch
                id={telemetrySwitchId}
                checked={telemetryEnvDisabled ? false : draftTelemetryEnabled}
                disabled={busy !== null || telemetryEnvDisabled}
                aria-label={t("telemetry.title")}
                onCheckedChange={(checked) => {
                  setDraftTelemetryEnabled(Boolean(checked))
                  setTelemetryDirty(true)
                }}
                className="mt-0.5 shrink-0"
              />
            </div>
            <TelemetryDisclosure
              mode="collapsible"
              contentClassName="max-h-44 overflow-y-auto overscroll-contain pr-1"
            />
          </div>

          {offlineProvidersMergedCount > 0 && (
            <p
              role="status"
              className="flex items-center gap-2 rounded-xl bg-success/10 px-3.5 py-2.5 text-xs text-success ring-1 ring-success/25"
            >
              <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t("desktop.enrollProvidersMerged", { count: offlineProvidersMergedCount })}</span>
            </p>
          )}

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
              {primaryLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
