"use client"

import Link from "next/link"
import type { MouseEvent } from "react"

import { useI18n } from "@/components/i18n-provider"
import { APP_CONFIG } from "@/lib/config"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { cn } from "@/lib/utils"

function resolveSafeHref(override: string | null | undefined, fallback: string): string {
  const value = (override ?? "").trim()
  if (!value) return fallback
  if (value.startsWith("/") && !value.startsWith("//")) return value
  if (/^https?:\/\//i.test(value)) return value
  return fallback
}

function LegalLink({ href, label }: { href: string; label: string }) {
  const isExternal = /^https?:\/\//i.test(href)
  const className =
    "font-medium text-foreground underline-offset-4 transition-colors hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"

  if (!isExternal) {
    return (
      <Link href={href} className={className}>
        {label}
      </Link>
    )
  }

  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    event.preventDefault()
    void bridge.openExternal(href)
  }

  return (
    <a href={href} target="_blank" rel="noopener noreferrer" onClick={onClick} className={className}>
      {label}
    </a>
  )
}

/**
 * Lightweight v2-parity legal notice shown beneath sign-in / registration / OIDC / Desktop server buttons.
 * Respects self-hosted overrides returned by `GET /auth/config` (`terms_url` / `privacy_url`) and env fallbacks.
 */
export function LegalNotice({
  termsUrl,
  privacyUrl,
  className,
}: {
  termsUrl?: string | null
  privacyUrl?: string | null
  className?: string
}) {
  const { t } = useI18n()
  const resolvedTerms = resolveSafeHref(termsUrl, APP_CONFIG.termsUrl)
  const resolvedPrivacy = resolveSafeHref(privacyUrl, APP_CONFIG.privacyUrl)

  return (
    <p className={cn("text-center text-xs leading-relaxed text-muted-foreground", className)}>
      {t("signIn.legalNoticePrefix")}
      <LegalLink href={resolvedTerms} label={t("terms.title")} />
      {t("signIn.legalNoticeAnd")}
      <LegalLink href={resolvedPrivacy} label={t("privacy.title")} />
      {t("signIn.legalNoticeSuffix")}
    </p>
  )
}
