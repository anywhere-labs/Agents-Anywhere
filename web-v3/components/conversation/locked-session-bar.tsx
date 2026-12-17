"use client"

import { useMemo, useState } from "react"
import { ArrowRightIcon, ChevronDownIcon, LoaderCircleIcon, LockIcon, RefreshCwIcon } from "lucide-react"

import { FLOATING_SURFACE } from "@/components/conversation/composer"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { SessionProviderOption } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export function LockedSessionBar({
  agent,
  checking = false,
  disabled = false,
  onRetry,
  className,
}: {
  agent: string
  checking?: boolean
  disabled?: boolean
  onRetry: () => void
  className?: string
}) {
  const { t } = useI18n()

  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="locked-session-bar"
      className={cn(
        FLOATING_SURFACE,
        "flex flex-col gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4",
        className
      )}
    >
      <div className="flex min-w-0 items-start gap-3 sm:items-center">
        <span
          aria-hidden="true"
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-warning/12 text-warning sm:mt-0"
        >
          <LockIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium leading-snug text-foreground">
            {t("conv.lockedByOtherTitle", { agent })}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("conv.lockedByOtherDesc")}
          </p>
        </div>
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={checking || disabled}
        aria-busy={checking || undefined}
        onClick={onRetry}
        className="h-8 shrink-0 self-end gap-1.5 rounded-full px-3.5 text-xs font-medium sm:self-center"
      >
        <RefreshCwIcon
          aria-hidden="true"
          className={cn("size-3.5", checking && "motion-safe:animate-spin")}
        />
        <span>{checking ? t("conv.retryingTakeover") : t("conv.retryTakeover")}</span>
      </Button>
    </div>
  )
}

export function ProviderLockedSessionBar({
  agent,
  threadProvider,
  activeProvider,
  availableProviders,
  continuing = false,
  disabled = false,
  onContinue,
  className,
}: {
  agent: string
  threadProvider?: string
  activeProvider?: string
  availableProviders: readonly SessionProviderOption[]
  continuing?: boolean
  disabled?: boolean
  onContinue: (providerId: string, providerName: string) => void
  className?: string
}) {
  const { t } = useI18n()

  const defaultId = useMemo(() => {
    if (activeProvider && availableProviders.some((p) => p.id === activeProvider)) {
      return activeProvider
    }
    return availableProviders[0]?.id ?? ""
  }, [activeProvider, availableProviders])

  const [pickedId, setPickedId] = useState<string>("")
  const selectedId =
    pickedId && availableProviders.some((p) => p.id === pickedId) ? pickedId : defaultId
  const selectedOption = availableProviders.find((p) => p.id === selectedId) ?? availableProviders[0]

  const title = threadProvider
    ? t("conv.providerLockedTitle", { agent, provider: threadProvider })
    : t("conv.providerLockedTitleUnknown", { agent })
  const description =
    availableProviders.length > 0
      ? t("conv.providerLockedDesc", { agent })
      : t("conv.providerLockedNoActiveDesc", { agent })

  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="provider-locked-session-bar"
      className={cn(
        FLOATING_SURFACE,
        "flex flex-col gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4",
        className
      )}
    >
      <div className="flex min-w-0 items-start gap-3 sm:items-center">
        <span
          aria-hidden="true"
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-warning/12 text-warning sm:mt-0"
        >
          <LockIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium leading-snug text-foreground">{title}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>

      {selectedOption ? (
        <div className="flex max-w-full flex-wrap items-center justify-end gap-2 self-end sm:shrink-0 sm:flex-nowrap sm:self-center">
          {availableProviders.length > 1 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={continuing || disabled}
                    aria-label={t("conv.providerPickerLabel", { agent })}
                    className="h-8 max-w-48 gap-1.5 rounded-full px-3 text-xs font-medium"
                  >
                    <span className="truncate">{selectedOption.name}</span>
                    <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" side="top" className="w-auto min-w-52">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t("conv.providerPickerLabel", { agent })}</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={selectedOption.id}
                    onValueChange={(value) => {
                      if (typeof value === "string" && value) setPickedId(value)
                    }}
                  >
                    {availableProviders.map((provider) => (
                      <DropdownMenuRadioItem key={provider.id} value={provider.id}>
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="truncate">{provider.name}</span>
                          {provider.id === activeProvider && (
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {t("conv.providerActiveTag")}
                            </span>
                          )}
                        </span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={continuing || disabled}
            aria-busy={continuing || undefined}
            onClick={() => onContinue(selectedOption.id, selectedOption.name)}
            className="h-8 shrink-0 gap-1.5 rounded-full px-3.5 text-xs font-medium"
          >
            {continuing ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
            ) : (
              <ArrowRightIcon aria-hidden="true" className="size-3.5" />
            )}
            <span>
              {continuing
                ? t("conv.continuingWithProvider")
                : availableProviders.length === 1
                  ? t("conv.continueWithProvider", { provider: selectedOption.name })
                  : t("conv.continueWithProviderShort")}
            </span>
          </Button>
        </div>
      ) : null}
    </div>
  )
}
