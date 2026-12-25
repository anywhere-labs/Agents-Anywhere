"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { ArrowLeftIcon, MoonIcon, SunIcon } from "lucide-react"
import { useTheme } from "next-themes"

import { BrandWordmark } from "@/components/brand-wordmark"
import { useI18n } from "@/components/i18n-provider"
import { LanguageButton } from "@/components/language-menu"
import { Button } from "@/components/ui/button"
import { APP_CONFIG } from "@/lib/config"
import type { MessageKey } from "@/lib/i18n"

export type LegalDocumentKind = "terms" | "privacy"

const TERMS_SECTIONS = [
  "scope",
  "account",
  "localAndDevices",
  "acceptableUse",
  "thirdParty",
  "availability",
  "changes",
] as const

const PRIVACY_SECTIONS = [
  "local",
  "server",
  "encryption",
  "driveAndOrches",
  "agents",
  "improvement",
  "retention",
  "contact",
] as const

/** Standalone public legal document screen (Terms of Service / Privacy Policy), reachable without signing in. */
export function LegalDocumentScreen({ kind }: { kind: LegalDocumentKind }) {
  const { t } = useI18n()
  const { resolvedTheme, setTheme } = useTheme()
  const router = useRouter()

  const prefix = kind === "terms" ? "terms" : "privacy"
  const otherHref = kind === "terms" ? "/privacy" : "/terms"
  const otherLabelKey: MessageKey = kind === "terms" ? "privacy.title" : "terms.title"
  const sections = kind === "terms" ? TERMS_SECTIONS : PRIVACY_SECTIONS

  const goBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.back()
    } else {
      router.push("/sign-in")
    }
  }

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="sticky top-0 z-20 border-b border-border/60 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 w-full max-w-3xl items-center justify-between gap-3 px-6">
          <div className="flex min-w-0 items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={goBack}>
              <ArrowLeftIcon className="size-3.5" />
              {t("legal.back")}
            </Button>
            <span className="hidden text-muted-foreground/50 sm:inline" aria-hidden>
              /
            </span>
            <Link href="/" className="hidden h-8 shrink-0 items-center sm:inline-flex">
              <BrandWordmark name={APP_CONFIG.brandName} className="text-base" />
            </Link>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              nativeButton={false}
              render={<Link href={otherHref} />}
            >
              {t(otherLabelKey)}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("signIn.toggleTheme")}
              onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
            >
              <SunIcon className="hidden size-4 dark:block" />
              <MoonIcon className="block size-4 dark:hidden" />
            </Button>
            <LanguageButton />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-3xl px-6 py-12 sm:py-16">
        <h1 className="font-heading text-3xl font-semibold tracking-tight text-pretty sm:text-4xl">
          {t(`${prefix}.title` as MessageKey)}
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          {t(`${prefix}.updated` as MessageKey)}
        </p>
        <p className="mt-8 text-base leading-relaxed text-pretty text-muted-foreground">
          {t(`${prefix}.introduction` as MessageKey)}
        </p>

        <div className="mt-12 flex flex-col gap-9">
          {sections.map((sectionId) => (
            <section key={sectionId} className="flex flex-col gap-2.5">
              <h2 className="font-heading text-lg font-medium tracking-tight text-foreground">
                {t(`${prefix}.sections.${sectionId}.title` as MessageKey)}
              </h2>
              <p className="text-sm leading-7 text-pretty text-muted-foreground">
                {t(`${prefix}.sections.${sectionId}.body` as MessageKey)}
              </p>
            </section>
          ))}
        </div>
      </main>
    </div>
  )
}
