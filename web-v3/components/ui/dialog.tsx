"use client"

import * as React from "react"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"
import { cn } from "@/lib/utils"

import { Button } from "@/components/ui/button"
import { useI18n } from "@/components/i18n-provider"
import { ScrollArea } from "@/components/ui/scroll-area"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { XIcon } from "lucide-react"

function NativeModalChromeGuard() {
  React.useEffect(() => {
    if (!isNativeMobileBridgeActive()) return
    return getMobileBridge().acquireChromeModal()
  }, [])
  return null
}

const DialogDepthContext = React.createContext(0)

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
  const depth = React.useContext(DialogDepthContext)
  return (
    <DialogDepthContext.Provider value={depth + 1}>
      <DialogPrimitive.Root data-slot="dialog" {...props} />
    </DialogDepthContext.Provider>
  )
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  forceRender,
  ...props
}: DialogPrimitive.Backdrop.Props) {
  const isNested = React.useContext(DialogDepthContext) > 1
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      forceRender={forceRender ?? isNested}
      className={cn(
        "fixed inset-0 isolate z-50 overscroll-contain duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        isNested
          ? "bg-black/45 supports-backdrop-filter:backdrop-blur-[2px] dark:bg-black/65"
          : "bg-black/80 supports-backdrop-filter:backdrop-blur-xs",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  overlayClassName,
  children,
  showCloseButton = true,
  scrollable = false,
  ...props
}: DialogPrimitive.Popup.Props & {
  overlayClassName?: string
  showCloseButton?: boolean
  /**
   * Scroll the content in a ScrollArea once it reaches the popup's
   * `max-h-*` (pass one in `className`); the close button stays in place.
   */
  scrollable?: boolean
}) {
  const { t } = useI18n()
  const isNested = React.useContext(DialogDepthContext) > 1
  return (
    <DialogPortal>
      <NativeModalChromeGuard />
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] grid-cols-1 -translate-x-1/2 -translate-y-1/2 gap-6 overscroll-contain rounded-card bg-popover p-6 text-sm text-popover-foreground ring-1 ring-foreground/5 duration-100 outline-none sm:max-w-md data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          isNested && "shadow-2xl ring-border/80 dark:ring-white/10",
          scrollable && "gap-0 overflow-hidden p-0",
          className
        )}
        {...props}
      >
        {scrollable ? (
          // max-h-[inherit] hands the popup's cap down to the scroll area.
          <ScrollArea className="max-h-[inherit]">
            <div className="grid grid-cols-1 gap-6 p-6">{children}</div>
          </ScrollArea>
        ) : (
          children
        )}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-4 right-4"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">{t("common.close")}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  const { t } = useI18n()
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          {t("common.close")}
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "font-heading text-base leading-none font-semibold",
        className
      )}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
