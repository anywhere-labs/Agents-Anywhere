"use client"

// Centered sign-in / add-account modal dialog rendered over the workbench (and admin console)
// so offline Desktop users and signed-in users never lose their page or get trapped on full-screen `/sign-in`.
import Link from "next/link"
import { usePathname } from "next/navigation"
import { useCallback } from "react"
import { BookOpenIcon } from "lucide-react"

import { rememberHelpReturnPath } from "@/components/help/help-return"
import { useI18n } from "@/components/i18n-provider"
import { SignInFlowBody, useSignInController } from "@/components/sign-in/sign-in-flow"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

export function SignInDialog({
  open,
  onOpenChange,
  addAccount = false,
  returnTo = "/",
  onSignedIn,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  addAccount?: boolean
  returnTo?: string
  onSignedIn?: () => void
}) {
  const { t } = useI18n()
  const pathname = usePathname()
  const handleSuccess = useCallback(() => {
    onOpenChange(false)
    onSignedIn?.()
  }, [onOpenChange, onSignedIn])

  const controller = useSignInController({
    isAddingAccount: addAccount,
    returnTo,
    active: open,
    onSuccess: handleSuccess,
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        scrollable
        className="max-h-[min(640px,calc(100dvh-3rem))] sm:max-w-[26rem]"
      >
        <DialogHeader className="pr-8">
          <DialogTitle className="text-lg font-semibold tracking-tight">{controller.title}</DialogTitle>
          <DialogDescription className={controller.description ? undefined : "sr-only"}>
            {controller.description ?? controller.title}
          </DialogDescription>
        </DialogHeader>
        <SignInFlowBody controller={controller} />
        <div className="border-t border-border/60 pt-3 text-center">
          <Link
            href="/help"
            onClick={() => {
              rememberHelpReturnPath(pathname || "/")
              onOpenChange(false)
            }}
            className="inline-flex items-center gap-1.5 rounded-sm text-xs font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            <BookOpenIcon className="size-3.5" aria-hidden="true" />
            <span>{t("signIn.helpLink")}</span>
          </Link>
        </div>
      </DialogContent>
    </Dialog>
  )
}
