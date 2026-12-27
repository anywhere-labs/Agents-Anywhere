"use client"

// Settings › Account & Cloud › Sync Encryption (PIN):
// The single source of truth for Account Cloud Sync Passphrase (PIN) protecting synced Model Credentials,
// Orches conversations, and Orches workspace files. Clearly separated from per-device E2EE tunnels via
// the bottom cross-layer signpost.

import { useState } from "react"
import { CheckIcon, InfoIcon, LoaderCircleIcon, LockIcon, LockOpenIcon, ShieldCheckIcon } from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { Field } from "@/components/field"
import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DeviceSettingsSignpost } from "@/components/workbench/device-settings-signpost"
import { Card } from "@/components/workbench/settings-parts"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import { assessPassphraseStrength } from "@/lib/providers/crypto"
import { useAccountProviders } from "@/lib/state/account-providers-context"
import { cn } from "@/lib/utils"

export function SettingsSyncPinSection({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const hideModelCredentials = useModelCredentialsRestricted()
  const {
    encryptionEnabled,
    encryptionUnlocked,
    enableEncryption,
    unlockEncryption,
    lockEncryption,
    changeEncryptionPassword,
    resetEncryption,
    disableEncryption,
  } = useAccountProviders()

  const [password, setPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [resetNewPassword, setResetNewPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [disableOpen, setDisableOpen] = useState(false)

  const strength = assessPassphraseStrength(
    encryptionEnabled && encryptionUnlocked ? newPassword : password
  )

  const statusBadge = !encryptionEnabled ? (
    <Badge variant="secondary" className="shrink-0 gap-1.5 font-normal text-muted-foreground">
      <ShieldCheckIcon className="size-3" aria-hidden="true" />
      {t("syncPin.statusOff")}
    </Badge>
  ) : encryptionUnlocked ? (
    <Badge variant="secondary" className="shrink-0 gap-1.5 font-normal text-success">
      <LockOpenIcon className="size-3" aria-hidden="true" />
      {t("syncPin.statusUnlocked")}
    </Badge>
  ) : (
    <Badge variant="warning" className="shrink-0 gap-1.5 font-normal">
      <LockIcon className="size-3" aria-hidden="true" />
      {t("syncPin.statusLocked")}
    </Badge>
  )

  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
            {t(hideModelCredentials ? "syncPin.descRestricted" : "syncPin.desc")}
            <HelpLearnMoreLink href="/help/security#sync-pin" onNavigate={onClose} />
          </p>
          {statusBadge}
        </div>

        <Card>
          {/* Mode comparison: stacked cleanly so users immediately see default safety vs PIN benefits & tradeoffs */}
          <div className="divide-y divide-border/70">
            <div className="space-y-1 py-3.5">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">
                  {t("syncPin.modeStandardTitle")}
                </span>
                {!encryptionEnabled && (
                  <Badge variant="secondary" className="h-5 px-2 text-xs font-normal">
                    {t("syncPin.currentBadge")}
                  </Badge>
                )}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("syncPin.modeStandardDesc")}
              </p>
            </div>

            <div className="space-y-2 py-3.5">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">
                  {t("syncPin.modePinTitle")}
                </span>
                {encryptionEnabled && (
                  <Badge
                    variant={encryptionUnlocked ? "secondary" : "warning"}
                    className={cn(
                      "h-5 px-2 text-xs font-normal",
                      encryptionUnlocked && "text-success"
                    )}
                  >
                    {t("syncPin.currentBadge")}
                  </Badge>
                )}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("syncPin.modePinDesc")}
              </p>
              <ul className="space-y-1.5 pt-0.5 text-xs leading-relaxed text-muted-foreground">
                <li className="flex items-start gap-2">
                  <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                  <span>{t(hideModelCredentials ? "syncPin.protectedScopeRestricted" : "syncPin.protectedScope")}</span>
                </li>
                <li className="flex items-start gap-2">
                  <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>{t("syncPin.tradeoffSummary")}</span>
                </li>
              </ul>
            </div>
          </div>

          {!encryptionEnabled ? (
            <form
              className="space-y-3 py-3.5"
              onSubmit={async (e) => {
                e.preventDefault()
                if (!password || busy) return
                setBusy(true)
                try {
                  await enableEncryption(password)
                  setPassword("")
                  toast.success(t("common.saved"))
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : String(err))
                } finally {
                  setBusy(false)
                }
              }}
            >
              <Field label={t("syncPin.passphraseLabel")}>
                <PasswordInput
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("syncPin.passphrasePlaceholder")}
                  showLabel={t("common.showPassword")}
                  hideLabel={t("common.hidePassword")}
                />
              </Field>
              {password.length > 0 && strength === "short" && (
                <p className="text-xs text-warning">{t("assistant.e2eeShortWarning")}</p>
              )}
              <div>
                <Button type="submit" size="sm" disabled={!password || busy}>
                  {busy && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                  {t("syncPin.enableAction")}
                </Button>
              </div>
            </form>
          ) : !encryptionUnlocked ? (
            <form
              className="space-y-3 py-3.5"
              onSubmit={async (e) => {
                e.preventDefault()
                if (!password || busy) return
                setBusy(true)
                try {
                  await unlockEncryption(password)
                  setPassword("")
                  toast.success(t("common.saved"))
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : String(err))
                } finally {
                  setBusy(false)
                }
              }}
            >
              <p className="text-xs text-warning">
                {t(hideModelCredentials ? "syncPin.lockedDescRestricted" : "syncPin.lockedDesc")}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-48 flex-1">
                  <PasswordInput
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t("syncPin.passphrasePlaceholder")}
                    showLabel={t("common.showPassword")}
                    hideLabel={t("common.hidePassword")}
                  />
                </div>
                <Button type="submit" size="sm" disabled={!password || busy}>
                  {busy && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                  {t("syncPin.unlockAction")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={busy}
                  onClick={() => setResetOpen(true)}
                >
                  {t("syncPin.resetAction")}
                </Button>
              </div>
            </form>
          ) : (
            <div className="space-y-3 py-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-48 flex-1">
                  <PasswordInput
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder={t("syncPin.newPassphrasePlaceholder")}
                    showLabel={t("common.showPassword")}
                    hideLabel={t("common.hidePassword")}
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!newPassword || busy}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      await changeEncryptionPassword(newPassword)
                      setNewPassword("")
                      toast.success(t("common.saved"))
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : String(err))
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  {t("syncPin.changeAction")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void lockEncryption()}
                >
                  {t("syncPin.lockAction")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={busy}
                  onClick={() => setDisableOpen(true)}
                >
                  {t("syncPin.disableAction")}
                </Button>
              </div>
              {newPassword.length > 0 && strength === "short" && (
                <p className="text-xs text-warning">{t("assistant.e2eeShortWarning")}</p>
              )}
            </div>
          )}
        </Card>
      </section>

      <DeviceSettingsSignpost
        targetTab="encryption"
        description={t("settings.signpost.syncPinToDeviceDesc")}
        actionLabel={t("settings.signpost.openDeviceEncryption")}
        onNavigate={onClose}
      />

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={(next) => {
          if (!busy) setResetOpen(next)
        }}
        title={t("syncPin.resetConfirmTitle")}
        description={t(hideModelCredentials ? "syncPin.resetConfirmDescRestricted" : "syncPin.resetConfirmDesc")}
        confirmLabel={t("syncPin.resetConfirmAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={busy}
        onConfirm={async () => {
          setBusy(true)
          try {
            await resetEncryption(resetNewPassword || undefined)
            setResetNewPassword("")
            setResetOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="py-2">
          <Field label={t("assistant.optionalNewPassword")}>
            <PasswordInput
              value={resetNewPassword}
              onChange={(e) => setResetNewPassword(e.target.value)}
              placeholder={t("syncPin.passphrasePlaceholder")}
              showLabel={t("common.showPassword")}
              hideLabel={t("common.hidePassword")}
            />
          </Field>
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={disableOpen}
        onOpenChange={(next) => {
          if (!busy) setDisableOpen(next)
        }}
        title={t("syncPin.disableConfirmTitle")}
        description={t("syncPin.disableConfirmDesc")}
        confirmLabel={t("syncPin.disableConfirmAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={busy}
        onConfirm={async () => {
          setBusy(true)
          try {
            await disableEncryption(true)
            setDisableOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setBusy(false)
          }
        }}
      />
    </div>
  )
}
