"use client"

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect } from "react"
import { ArrowLeftIcon, BookOpenIcon } from "lucide-react"

import { AnnouncementGate } from "@/components/announcements/announcement-gate"
import { BrandWordmark } from "@/components/brand-wordmark"
import { rememberHelpReturnPath } from "@/components/help/help-return"
import { useI18n } from "@/components/i18n-provider"
import { SignInFlowBody, useSignInController } from "@/components/sign-in/sign-in-flow"
import { AuthHeaderActions, SignInShell, StepHeading } from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { APP_CONFIG } from "@/lib/config"
import { safeNextPath } from "@/lib/oauth/consent"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"

function SignInInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const isAddingAccount = searchParams.get("add") === "1"
  const rawNext = searchParams.get("next")
  // Where to go after signing in, e.g. back to an MCP consent page (`/oauth/authorize?...`).
  const nextPath = safeNextPath(rawNext) ?? "/"

  const { ready, activeAccount } = useWorkbench()
  const desktop = isDesktopApp()

  // Desktop opens sign-in inside the workbench's centered modal dialog so offline users are never trapped full-screen.
  useEffect(() => {
    if (!ready || !desktop) return
    const params = new URLSearchParams()
    params.set("sign-in", isAddingAccount ? "add" : "1")
    if (rawNext && nextPath !== "/") params.set("next", nextPath)
    router.replace(`/?${params.toString()}`)
  }, [ready, desktop, isAddingAccount, rawNext, nextPath, router])

  // Web users who are already signed in (and not adding another account) go straight to their destination.
  useEffect(() => {
    if (!ready || desktop) return
    if (activeAccount && !isAddingAccount) {
      router.replace(nextPath)
    }
  }, [ready, desktop, activeAccount, isAddingAccount, nextPath, router])

  const handleSuccess = useCallback(() => {
    router.replace(nextPath)
  }, [nextPath, router])

  const controller = useSignInController({
    isAddingAccount,
    returnTo: nextPath,
    active: ready && !desktop,
    onSuccess: handleSuccess,
  })

  if (!ready || desktop) return <FullPageSpinner label={t("common.loading")} />

  return (
    <SignInShell
      brandName={APP_CONFIG.brandName}
      homeHref={nextPath}
      headerEnd={
        <AuthHeaderActions>
          <Button
            variant="ghost"
            size="sm"
            nativeButton={false}
            render={
              <Link
                href="/help"
                onClick={() => rememberHelpReturnPath("/sign-in")}
              />
            }
          >
            <BookOpenIcon className="size-3.5" />
            {t("signIn.helpLink")}
          </Button>
          {activeAccount && isAddingAccount && (
            <Button
              variant="ghost"
              size="sm"
              nativeButton={false}
              render={<Link href={nextPath} />}
            >
              <ArrowLeftIcon className="size-3.5" />
              {t("shell.backToWorkbench")}
            </Button>
          )}
        </AuthHeaderActions>
      }
      footer={
        <p className="text-center text-xs text-muted-foreground">
          {t("signIn.helpFooterPrompt")}{" "}
          <Link
            href="/help"
            onClick={() => rememberHelpReturnPath("/sign-in")}
            className="font-medium text-foreground underline-offset-4 transition-colors hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            {t("signIn.helpFooterLink")}
          </Link>
        </p>
      }
    >
      <div className="w-full max-w-sm space-y-4">
        <StepHeading
          title={
            controller.showBrandHeading ? (
              <span className="inline-flex flex-wrap items-baseline justify-center gap-x-2 gap-y-1">
                <span>{t("signIn.titleBrand")}</span>
                <BrandWordmark size="default" className="text-2xl" />
              </span>
            ) : (
              controller.title
            )
          }
          description={controller.description}
        />
        <SignInFlowBody controller={controller} />
      </div>
      <AnnouncementGate serverUrl={controller.serverUrl || null} />
    </SignInShell>
  )
}

export default function SignInPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <SignInInner />
    </Suspense>
  )
}
