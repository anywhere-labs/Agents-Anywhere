"use client"

// Quiet bottom-centered hint pill mounted on `/new`.
// - Rotates cleanly to the next eligible tip on every visit to `/new`.
// - Provides a quiet "Got it" action to permanently dismiss just the current tip without interrupting the user.
// - On the first click of the close (`×`) button, asks once whether to hide only this tip or disable tips on this device.
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import {
  CommandIcon,
  KeyRoundIcon,
  MessageSquarePlusIcon,
  PanelRightIcon,
  PaperclipIcon,
  SmartphoneIcon,
  SparklesIcon,
  StarIcon,
  TerminalIcon,
  WifiIcon,
  XIcon,
} from "lucide-react"

import { rememberHelpReturnPath } from "@/components/help/help-return"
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
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { openExternalUrl } from "@/lib/workbench/dsh-download"
import {
  buildDisableAllHintsPatch,
  buildDismissHintPatch,
  GITHUB_STAR_URL,
  selectActiveHint,
  WORKBENCH_HINTS,
  type WorkbenchHintId,
  type WorkbenchHintSpec,
} from "@/lib/workbench/hints"
import type { WorkbenchLocalPrefs } from "@/lib/workbench/local-prefs"

const KEYBOARD_HEIGHT_DROP_PX = 140

function useVirtualKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return
    const vv = window.visualViewport
    const update = () => {
      const delta = window.innerHeight - vv.height
      setOpen(delta > KEYBOARD_HEIGHT_DROP_PX)
    }
    update()
    vv.addEventListener("resize", update)
    return () => vv.removeEventListener("resize", update)
  }, [])
  return open
}

function resolveHintIcon(icon: WorkbenchHintSpec["icon"]) {
  switch (icon) {
    case "star":
      return StarIcon
    case "smartphone":
      return SmartphoneIcon
    case "command":
      return CommandIcon
    case "wifi":
      return WifiIcon
    case "key":
      return KeyRoundIcon
    case "message":
      return MessageSquarePlusIcon
    case "terminal":
      return TerminalIcon
    case "panel":
      return PanelRightIcon
    case "paperclip":
      return PaperclipIcon
    default:
      return SparklesIcon
  }
}

export function WorkbenchHint({
  prefs,
  onUpdatePrefs,
  desktopMode,
  localDeviceId,
  signedIn,
  conversationCount,
  suppressed,
}: {
  prefs: WorkbenchLocalPrefs
  onUpdatePrefs: (
    patch: Partial<WorkbenchLocalPrefs> | ((prev: WorkbenchLocalPrefs) => Partial<WorkbenchLocalPrefs>)
  ) => void
  desktopMode: boolean
  localDeviceId?: string | null
  signedIn: boolean
  conversationCount: number
  suppressed: boolean
}) {
  const { t } = useI18n()
  const router = useRouter()
  const { openPalette, openSettings, openSignIn } = useWorkbenchUi()
  const keyboardOpen = useVirtualKeyboardOpen()
  const [mounted, setMounted] = useState(false)
  const [visitHintId, setVisitHintId] = useState<WorkbenchHintId | null>(null)
  const [hiddenForVisit, setHiddenForVisit] = useState(false)
  const [dismissDialogOpen, setDismissDialogOpen] = useState(false)

  const onUpdatePrefsRef = useRef(onUpdatePrefs)
  onUpdatePrefsRef.current = onUpdatePrefs

  useEffect(() => {
    queueMicrotask(() => setMounted(true))
  }, [])

  // Pick and record a rotated hint once per `/new` visit (or when tips are re-enabled in Settings).
  useEffect(() => {
    if (!mounted) return
    if (prefs.showHints === false) {
      setVisitHintId(null)
      setHiddenForVisit(false)
      setDismissDialogOpen(false)
      return
    }
    if (hiddenForVisit || suppressed || keyboardOpen) return
    if (visitHintId !== null && !(prefs.dismissedHints ?? []).includes(visitHintId)) return

    const picked = selectActiveHint({
      showHints: prefs.showHints,
      suppressed: false,
      dismissedHints: prefs.dismissedHints,
      lastHintShownId: prefs.lastHintShownId,
      desktopMode,
      localDeviceId,
      signedIn,
      conversationCount,
    })
    if (!picked) {
      setVisitHintId(null)
      return
    }
    setVisitHintId(picked.id)
    if (prefs.lastHintShownId !== picked.id) {
      onUpdatePrefsRef.current({ lastHintShownId: picked.id })
    }
  }, [
    mounted,
    prefs.showHints,
    prefs.dismissedHints,
    prefs.lastHintShownId,
    hiddenForVisit,
    suppressed,
    keyboardOpen,
    visitHintId,
    desktopMode,
    localDeviceId,
    signedIn,
    conversationCount,
  ])

  if (!mounted || prefs.showHints === false || hiddenForVisit || suppressed || keyboardOpen || !visitHintId) {
    return null
  }

  const hint = WORKBENCH_HINTS.find((h) => h.id === visitHintId) ?? null
  if (!hint || (prefs.dismissedHints ?? []).includes(hint.id)) return null

  const dismissSingle = (markPrompted = false) => {
    setDismissDialogOpen(false)
    setHiddenForVisit(true)
    onUpdatePrefs((prev) => buildDismissHintPatch(prev.dismissedHints, hint.id, { markPrompted }))
  }

  const disableAllOnDevice = () => {
    setDismissDialogOpen(false)
    setHiddenForVisit(true)
    onUpdatePrefs(buildDisableAllHintsPatch())
  }

  const handleCloseClick = () => {
    if (!prefs.hintDismissPrompted) {
      setDismissDialogOpen(true)
      return
    }
    dismissSingle(false)
  }

  const handleAction = () => {
    if (hint.dismissOnAction) dismissSingle(false)
    if (hint.actionKind === "help-mention" || hint.actionKind === "help-orches") {
      rememberHelpReturnPath("/new")
      router.push("/help/orches")
    } else if (hint.actionKind === "help-workspace") {
      rememberHelpReturnPath("/new")
      router.push("/help/workspace")
    } else if (hint.actionKind === "open-palette") {
      openPalette()
    } else if (hint.actionKind === "open-local-direct") {
      if (localDeviceId) {
        router.push(buildDeviceSettingsDeepLink(localDeviceId, "lan"))
      }
    } else if (hint.actionKind === "open-providers") {
      openSettings("providers")
    } else if (hint.actionKind === "open-sign-in") {
      openSignIn()
    } else if (hint.actionKind === "open-github") {
      void openExternalUrl(GITHUB_STAR_URL).catch(() => undefined)
    }
  }

  const shortcut = isMacPlatform() ? "⌘K" : "Ctrl+K"
  const text = hint.id === "preview-cmdk" ? t(hint.textKey, { shortcut }) : t(hint.textKey)
  const Icon = resolveHintIcon(hint.icon)

  return (
    <>
      <div
        data-slot="workbench-hint-container"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center px-4 pb-[max(1.25rem,env(safe-area-inset-bottom,0px))]"
      >
        <div
          role="note"
          data-slot="workbench-hint"
          data-hint-id={hint.id}
          className="aa-workbench-hint pointer-events-auto inline-flex min-h-[34px] max-w-full items-center gap-2 rounded-full bg-card/85 px-3.5 py-1.5 text-xs text-muted-foreground shadow-xs ring-1 ring-border/70 backdrop-blur-sm"
        >
          <Icon className="size-3.5 shrink-0 text-muted-foreground/80" aria-hidden="true" />
          <span className="min-w-0 truncate">{text}</span>
          <button
            type="button"
            onClick={handleAction}
            className="shrink-0 rounded-sm font-medium text-foreground underline-offset-4 transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            {t(hint.actionKey)}
          </button>
          <span aria-hidden="true" className="h-3 w-px shrink-0 bg-border/80" />
          <button
            type="button"
            data-hint-acknowledge=""
            onClick={() => dismissSingle(false)}
            className="shrink-0 rounded-full px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            {t("hints.gotIt")}
          </button>
          <button
            type="button"
            data-hint-close=""
            onClick={handleCloseClick}
            aria-label={t("hints.closeAria")}
            title={t("hints.closeAria")}
            className="-mr-1 flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            <XIcon className="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      <Dialog open={dismissDialogOpen} onOpenChange={setDismissDialogOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("hints.dismissDialogTitle")}</DialogTitle>
            <DialogDescription>{t("hints.dismissDialogDesc")}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col gap-2 sm:flex-col">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="w-full"
              onClick={() => dismissSingle(true)}
            >
              {t("hints.dismissOnlyThis")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full"
              onClick={disableAllOnDevice}
            >
              {t("hints.disableAllOnDevice")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
