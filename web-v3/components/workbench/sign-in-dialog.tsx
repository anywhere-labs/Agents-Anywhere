"use client"

// Centered sign-in / add-account modal dialog rendered over the workbench (and admin console)
// so offline Desktop users and signed-in users never lose their page or get trapped on full-screen `/sign-in`.
import { useCallback } from "react"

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
      </DialogContent>
    </Dialog>
  )
}
