"use client"

import { useEffect, useRef } from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  isNativeMobileBridgeActive,
  nativeConfirm,
  reactNodeToPlainText,
} from "@/lib/mobile-embed/native-ui"

/**
 * Asks before an action that cannot be taken back. Stays open while the
 * action runs; the caller closes it once the action succeeds.
 * In `aa.native/3` mobile embed mode, delegates to native `ui.confirm` instead of rendering a web modal.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = false,
  pending = false,
  confirmDisabled = false,
  onConfirm,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: React.ReactNode
  description?: React.ReactNode
  confirmLabel: React.ReactNode
  cancelLabel?: React.ReactNode
  destructive?: boolean
  pending?: boolean
  confirmDisabled?: boolean
  onConfirm: () => void
  children?: React.ReactNode
}) {
  const mobileNative = isNativeMobileBridgeActive()
  const promptedRef = useRef(false)
  const latestRef = useRef({
    title,
    description,
    children,
    confirmLabel,
    cancelLabel,
    destructive,
    onConfirm,
    onOpenChange,
  })
  useEffect(() => {
    latestRef.current = {
      title,
      description,
      children,
      confirmLabel,
      cancelLabel,
      destructive,
      onConfirm,
      onOpenChange,
    }
  })

  useEffect(() => {
    if (!mobileNative) return
    if (!open) {
      promptedRef.current = false
      return
    }
    if (promptedRef.current) return
    promptedRef.current = true
    let active = true
    const snap = latestRef.current
    const descText = reactNodeToPlainText(snap.description)
    const extraText = reactNodeToPlainText(snap.children)
    const message = [descText, extraText].filter(Boolean).join("\n") || undefined
    void nativeConfirm({
      title: reactNodeToPlainText(snap.title) || "Confirm",
      ...(message ? { message } : {}),
      confirmLabel: reactNodeToPlainText(snap.confirmLabel) || "Confirm",
      cancelLabel: reactNodeToPlainText(snap.cancelLabel) || undefined,
      destructive: snap.destructive,
    })
      .then((confirmed) => {
        if (!active) return
        if (confirmed) {
          latestRef.current.onConfirm()
        } else {
          latestRef.current.onOpenChange(false)
        }
      })
      .catch(() => {
        if (active) latestRef.current.onOpenChange(false)
      })
    return () => {
      active = false
    }
  }, [mobileNative, open])

  if (mobileNative) {
    return null
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && (
            <AlertDialogDescription>{description}</AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? "destructive" : "default"}
            disabled={pending || confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
