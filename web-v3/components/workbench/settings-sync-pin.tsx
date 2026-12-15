"use client"

// Settings › Account & Cloud › Sync Encryption (PIN):
// The single source of truth for Account Cloud Sync Passphrase (PIN) protecting synced Model Credentials,
// Orches conversations, and Orches workspace files. Clearly separated from per-device E2EE tunnels via
// the bottom cross-layer signpost.

import { useState } from "react"
import { CheckIcon, LoaderCircleIcon, LockIcon, LockOpenIcon } from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { Field } from "@/components/field"
import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DeviceSettingsSignpost } from "@/components/workbench/device-settings-signpost"
import { Card, Group } from "@/components/workbench/settings-parts"
import { assessPassphraseStrength } from "@/lib/assistant/crypto"
import { useAssistant } from "@/lib/state/assistant-context"

export function SettingsSyncPinSection({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const {
    encryptionEnabled,
    encryptionUnlocked,
    enableEncryption,
    unlockEncryption,
    lockEncryption,
    changeEncryptionPassword,
    resetEncryption,
    disableEncryption,
  } = useAssistant()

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
    <Badge variant="secondary" className="gap-1 font-normal text-muted-foreground">
      {t("syncPin.statusOff")}
    </Badge>
  ) : encryptionUnlocked ? (
    <Badge variant="secondary" className="gap-1 font-normal text-success">
      <LockOpenIcon className="size-3" aria-hidden="true" />
      {t("syncPin.statusUnlocked")}
    </Badge>
  ) : (
    <Badge variant="warning" className="gap-1 font-normal">
      <LockIcon className="size-3" aria-hidden="true" />
      {t("syncPin.statusLocked")}
    </Badge>
  )

  return (
    <div className="space-y-6">
      <Group
        title={t("syncPin.title")}
        description={
          <>
            {t("syncPin.desc")}
            <HelpLearnMoreLink href="/help/security#sync-pin" onNavigate={onClose} />
          </>
        }
        action={statusBadge}
      >
        <Card>
          <div className="space-y-2 py-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t("syncPin.protectedTitle")}</p>
            <ul className="space-y-1.5 text-xs text-foreground">
              <li className="flex items-center gap-2">
                <CheckIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                <span>{t("syncPin.protectedProviders")}</span>
              </li>
              <li className="flex items-center gap-2">
                <CheckIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                <span>{t("syncPin.protectedOrches")}</span>
              </li>
            </ul>
            <p className="pt-1 text-xs leading-relaxed text-muted-foreground">
              {t("syncPin.recoveryNotice")}
            </p>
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
              <p className="text-xs text-warning">{t("syncPin.lockedDesc")}</p>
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
      </Group>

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
        description={t("syncPin.resetConfirmDesc")}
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
