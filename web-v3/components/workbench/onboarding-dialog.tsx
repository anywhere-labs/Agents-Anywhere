"use client"

// Clean first-run welcome dialog matching SignInDialog's compact proportions:
// centered brand greeting, 3 concise feature highlights with a restrained one-shot
// staggered entrance animation (compositor-only, respects prefers-reduced-motion),
// and a clear call to sign in (or continue offline on Desktop).
import { useCallback, type CSSProperties } from "react"
import { ArrowRightIcon, LaptopIcon, LockIcon } from "lucide-react"

import { BrandWordmark } from "@/components/brand-wordmark"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import type { MessageKey } from "@/lib/i18n"

export const ONBOARDING_STORAGE_KEY = "aa.onboarding.v3.seen"

export function hasSeenOnboarding(): boolean {
  if (typeof window === "undefined") return true
  try {
    return window.localStorage.getItem(ONBOARDING_STORAGE_KEY) === "1"
  } catch {
    return false
  }
}

export function markOnboardingSeen(): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "1")
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

function staggerDelay(ms: number): CSSProperties {
  return { "--aa-delay": `${ms}ms` } as CSSProperties
}

export interface OnboardingFeatureItem {
  id: string
  titleKey: MessageKey
  descKey: MessageKey
}

export const ONBOARDING_FEATURES: readonly OnboardingFeatureItem[] = [
  {
    id: "agents",
    titleKey: "onboarding.feat1.title",
    descKey: "onboarding.feat1.desc",
  },
  {
    id: "workspace",
    titleKey: "onboarding.feat2.title",
    descKey: "onboarding.feat2.desc",
  },
  {
    id: "security",
    titleKey: "onboarding.feat3.title",
    descKey: "onboarding.feat3.desc",
  },
] as const

const FEATURE_ICONS = {
  agents: LaptopIcon,
  workspace: OrchesIcon,
  security: LockIcon,
} as const

export function OnboardingDialog({
  open,
  onOpenChange,
  signedIn,
  onRequestSignIn,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  signedIn: boolean
  onRequestSignIn: () => void
}) {
  const { t } = useI18n()

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) markOnboardingSeen()
      onOpenChange(nextOpen)
    },
    [onOpenChange]
  )

  const handleDismiss = useCallback(() => {
    markOnboardingSeen()
    onOpenChange(false)
  }, [onOpenChange])

  const handlePrimary = useCallback(() => {
    markOnboardingSeen()
    onOpenChange(false)
    if (!signedIn) {
      onRequestSignIn()
    }
  }, [onOpenChange, onRequestSignIn, signedIn])

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        scrollable
        className="max-h-[min(620px,calc(100dvh-3rem))] sm:max-w-[26rem]"
      >
        {/* Centered brand greeting */}
        <DialogHeader
          style={staggerDelay(0)}
          className="aa-onboard-stagger items-center space-y-2.5 pt-2 text-center"
        >
          <BrandWordmark size="default" className="text-foreground" />
          <DialogTitle className="text-lg font-semibold tracking-tight">
            {t("onboarding.title")}
          </DialogTitle>
          <DialogDescription className="text-balance text-sm leading-relaxed text-muted-foreground">
            {t("onboarding.subtitle")}
          </DialogDescription>
        </DialogHeader>

        {/* 3 concise selling points with subtle staggered rise */}
        <ul className="space-y-4 py-1">
          {ONBOARDING_FEATURES.map((feat, idx) => {
            const Icon = FEATURE_ICONS[feat.id as keyof typeof FEATURE_ICONS]
            return (
              <li
                key={feat.id}
                style={staggerDelay(90 + idx * 75)}
                className="aa-onboard-stagger flex items-start gap-3.5"
              >
                <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground">
                  <Icon className="size-4" />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-sm font-medium text-foreground">{t(feat.titleKey)}</div>
                  <p className="text-sm leading-relaxed text-muted-foreground">{t(feat.descKey)}</p>
                </div>
              </li>
            )
          })}
        </ul>

        {/* Sign-in prompt footer */}
        <div
          style={staggerDelay(330)}
          className="aa-onboard-stagger flex flex-col gap-2 pt-1"
        >
          <Button type="button" size="lg" className="w-full" onClick={handlePrimary}>
            {signedIn ? t("onboarding.startWorking") : t("onboarding.signInNow")}
            <ArrowRightIcon className="size-4" />
          </Button>
          {!signedIn && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full text-muted-foreground"
              onClick={handleDismiss}
            >
              {t("onboarding.continueOffline")}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
