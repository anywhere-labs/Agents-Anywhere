"use client"

// In-app macOS pre-Keychain access notice dialog:
// Shown inside the Desktop window right before Electron `safeStorage` first accesses the macOS
// Login Keychain, explaining why secrets are stored in the system encrypted Keychain and asking
// the user to choose "Always Allow" in the upcoming macOS system dialog.

import { useCallback, useEffect, useState } from "react"
import { KeyRoundIcon, LoaderCircleIcon, ShieldCheckIcon } from "lucide-react"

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
import { getDesktopBridge, type DesktopKeychainNoticeState } from "@/lib/platform/desktop"

export function KeychainAccessDialogBody({
  authorizing,
  onContinue,
}: {
  authorizing: boolean
  onContinue: () => void
}) {
  const { t } = useI18n()
  return (
    <>
      <DialogHeader className="gap-2.5">
        <DialogTitle className="flex items-center gap-2 text-base">
          <KeyRoundIcon className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
          <span>{t("desktop.keychainNoticeTitle")}</span>
        </DialogTitle>
        <DialogDescription className="text-sm leading-relaxed text-foreground/90">
          {t("desktop.keychainNoticeBody")}
        </DialogDescription>
      </DialogHeader>

      <div className="flex items-start gap-2.5 rounded-2xl bg-card px-4 py-3 text-xs leading-relaxed text-muted-foreground">
        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
        <span>{t("desktop.keychainNoticeTip")}</span>
      </div>

      <DialogFooter>
        <Button
          type="button"
          autoFocus
          disabled={authorizing}
          onClick={onContinue}
          className="w-full sm:w-auto"
        >
          {authorizing && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
          {authorizing ? t("desktop.keychainNoticeAuthorizing") : t("desktop.keychainNoticeContinue")}
        </Button>
      </DialogFooter>
    </>
  )
}

export function KeychainAccessDialogView({
  state,
  onContinue,
}: {
  state: DesktopKeychainNoticeState
  onContinue: () => void
}) {
  if (state === "idle") return null
  const authorizing = state === "authorizing"

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(_open, _details) => {
        // Require explicit confirmation so macOS Keychain prompt never fires unexpectedly.
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-[420px]">
        <KeychainAccessDialogBody authorizing={authorizing} onContinue={onContinue} />
      </DialogContent>
    </Dialog>
  )
}

export function KeychainAccessDialog() {
  const [noticeState, setNoticeState] = useState<DesktopKeychainNoticeState>("idle")

  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge || bridge.platform !== "darwin") return
    const { getKeychainNoticeState, onKeychainNotice } = bridge.secureStore
    if (!getKeychainNoticeState || !onKeychainNotice) return

    let alive = true
    const unsub = onKeychainNotice((next) => {
      if (alive) setNoticeState(next)
    })
    void getKeychainNoticeState()
      .then((initial) => {
        if (alive) setNoticeState(initial)
      })
      .catch(() => undefined)

    return () => {
      alive = false
      unsub()
    }
  }, [])

  const handleContinue = useCallback(() => {
    const bridge = getDesktopBridge()
    const ack = bridge?.secureStore.acknowledgeKeychainNotice
    if (!ack) {
      setNoticeState("idle")
      return
    }
    setNoticeState("authorizing")
    void ack().catch(() => {
      setNoticeState("idle")
    })
  }, [])

  return <KeychainAccessDialogView state={noticeState} onContinue={handleContinue} />
}
