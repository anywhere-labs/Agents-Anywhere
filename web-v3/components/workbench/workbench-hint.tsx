"use client"

// Quiet single-line bottom-centered hint pill mounted on `/new`.
// Never shifts the centered composer, hides automatically when a notice/error or mobile soft keyboard is active,
// and respects permanent per-hint dismissal, 24-hour cooldown, and the "Show tips" preference.
import { useRouter } from "next/navigation"
import { useEffect, useState } from "react"
import { CommandIcon, SmartphoneIcon, SparklesIcon, StarIcon, XIcon } from "lucide-react"

import { rememberHelpReturnPath } from "@/components/help/help-return"
import { useI18n } from "@/components/i18n-provider"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { openExternalUrl } from "@/lib/workbench/dsh-download"
import {
  buildDismissHintPatch,
  GITHUB_STAR_URL,
  selectActiveHint,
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

export function WorkbenchHint({
  prefs,
  onUpdatePrefs,
  desktopMode,
  signedIn,
  conversationCount,
  suppressed,
}: {
  prefs: WorkbenchLocalPrefs
  onUpdatePrefs: (
    patch: Partial<WorkbenchLocalPrefs> | ((prev: WorkbenchLocalPrefs) => Partial<WorkbenchLocalPrefs>)
  ) => void
  desktopMode: boolean
  signedIn: boolean
  conversationCount: number
  suppressed: boolean
}) {
  const { t } = useI18n()
  const router = useRouter()
  const { openPalette, openSignIn } = useWorkbenchUi()
  const keyboardOpen = useVirtualKeyboardOpen()
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    queueMicrotask(() => setMounted(true))
  }, [])

  if (!mounted) return null

  const hint: WorkbenchHintSpec | null = selectActiveHint({
    showHints: prefs.showHints,
    suppressed: suppressed || keyboardOpen,
    dismissedHints: prefs.dismissedHints,
    lastHintDismissedAt: prefs.lastHintDismissedAt,
    desktopMode,
    signedIn,
    conversationCount,
  })

  if (!hint) return null

  const dismiss = () => {
    onUpdatePrefs((prev) => buildDismissHintPatch(prev.dismissedHints, hint.id))
  }

  const handleAction = () => {
    if (hint.dismissOnAction) dismiss()
    if (hint.actionKind === "help-mention") {
      rememberHelpReturnPath("/new")
      router.push("/help/orches")
    } else if (hint.actionKind === "open-palette") {
      openPalette()
    } else if (hint.actionKind === "open-sign-in") {
      openSignIn()
    } else if (hint.actionKind === "open-github") {
      void openExternalUrl(GITHUB_STAR_URL).catch(() => undefined)
    }
  }

  const shortcut = isMacPlatform() ? "⌘K" : "Ctrl+K"
  const text =
    hint.id === "preview-cmdk" ? t(hint.textKey, { shortcut }) : t(hint.textKey)

  const Icon =
    hint.icon === "star"
      ? StarIcon
      : hint.icon === "smartphone"
        ? SmartphoneIcon
        : hint.icon === "command"
          ? CommandIcon
          : SparklesIcon

  return (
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
        <button
          type="button"
          onClick={dismiss}
          aria-label={t("hints.dismiss")}
          title={t("hints.dismiss")}
          className="ml-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
        >
          <XIcon className="size-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
