"use client"

// Quiet Apple-style contextual "了解更多…" / "Learn more…" inline link for Settings panels:
//   - On Web & Desktop: remembers the caller's return route, closes any enclosing modal via `onNavigate`,
//     and navigates straight to `/help/...#section`.
//   - On Mobile Embed (`aa.native/3` WKWebView / Android WebView): `/help` is excluded from `out-mobile/`,
//     so clicks open `<webOrigin>/help/...#section` in the native in-app browser via `nav.open_link`.

import Link from "next/link"
import { useEffect, useState, type MouseEvent } from "react"

import { rememberHelpReturnPath } from "@/components/help/help-return"
import { useI18n } from "@/components/i18n-provider"
import { fetchAuthConfig } from "@/lib/api/control-http"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import type { AuthConfigResponse } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

function stripTrailingSlashes(path: string): string {
  let out = path
  while (out.endsWith("/")) {
    out = out.slice(0, -1)
  }
  return out
}

function normalizeHttpOrigin(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    if (parsed.hostname.toLowerCase() === "appassets.androidplatform.net") return null
    let basePath = stripTrailingSlashes(parsed.pathname)
    const lowered = basePath.toLowerCase()
    if (lowered === "/api/control") {
      basePath = ""
    } else if (lowered.endsWith("/api/control")) {
      basePath = stripTrailingSlashes(basePath.slice(0, -"/api/control".length))
    } else if (lowered === "/control") {
      basePath = ""
    } else if (lowered.endsWith("/control")) {
      basePath = stripTrailingSlashes(basePath.slice(0, -"/control".length))
    }
    return `${parsed.origin}${basePath}`
  } catch {
    return null
  }
}

export function extractWebOriginFromAuthConfig(config: AuthConfigResponse | null | undefined): string | null {
  if (!config) return null
  const explicit = normalizeHttpOrigin(config.web_origin)
  if (explicit) return explicit
  for (const candidate of [config.terms_url, config.privacy_url]) {
    if (!candidate) continue
    try {
      const parsed = new URL(candidate)
      const pathname = stripTrailingSlashes(parsed.pathname)
      const lowered = pathname.toLowerCase()
      let strippedPath: string | null = null
      if (lowered === "/terms" || lowered === "/privacy") {
        strippedPath = ""
      } else if (lowered.endsWith("/terms")) {
        strippedPath = stripTrailingSlashes(pathname.slice(0, -"/terms".length))
      } else if (lowered.endsWith("/privacy")) {
        strippedPath = stripTrailingSlashes(pathname.slice(0, -"/privacy".length))
      }
      if (strippedPath !== null) {
        const origin = normalizeHttpOrigin(`${parsed.origin}${strippedPath}`)
        if (origin) return origin
      }
    } catch {
      // Ignore relative or malformed legal URLs.
    }
  }
  return null
}

let cachedMobileHelpOrigin: string | null | undefined = undefined
let inflightMobileHelpOrigin: Promise<string | null> | null = null

export function resetMobileHelpOriginCacheForTests(): void {
  cachedMobileHelpOrigin = undefined
  inflightMobileHelpOrigin = null
}

export async function resolveMobileHelpOrigin(): Promise<string | null> {
  if (cachedMobileHelpOrigin !== undefined) return cachedMobileHelpOrigin
  if (inflightMobileHelpOrigin) return inflightMobileHelpOrigin
  inflightMobileHelpOrigin = fetchAuthConfig("/api/control")
    .then((config) => {
      const resolved = extractWebOriginFromAuthConfig(config)
      cachedMobileHelpOrigin = resolved
      return resolved
    })
    .catch(() => null)
    .finally(() => {
      inflightMobileHelpOrigin = null
    })
  return inflightMobileHelpOrigin
}

export function buildAbsoluteHelpUrl(origin: string, href: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "")
  const cleanHref = href.startsWith("/") ? href : `/${href}`
  return `${cleanOrigin}${cleanHref}`
}

export function HelpLearnMoreLink({
  href,
  label,
  onNavigate,
  className,
}: {
  href: string
  label?: string
  onNavigate?: () => void
  className?: string
}) {
  const { t } = useI18n()
  const hideModelCredentials = useModelCredentialsRestricted()
  const [mobileOriginState, setMobileOriginState] = useState<"unknown" | "unavailable" | string>(() => {
    if (!isNativeMobileBridgeActive()) return "unknown"
    if (cachedMobileHelpOrigin === undefined) return "unknown"
    return cachedMobileHelpOrigin ?? "unavailable"
  })

  useEffect(() => {
    if (hideModelCredentials || !isNativeMobileBridgeActive()) return
    let alive = true
    void resolveMobileHelpOrigin().then((origin) => {
      if (!alive) return
      setMobileOriginState(origin ?? "unavailable")
    })
    return () => {
      alive = false
    }
  }, [hideModelCredentials])

  if (hideModelCredentials) {
    return null
  }

  if (isNativeMobileBridgeActive() && mobileOriginState === "unavailable") {
    return null
  }

  const text = label ?? t("help.learnMore")
  const linkClass = cn(
    "inline whitespace-nowrap font-normal text-foreground/80 underline decoration-border-strong underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
    className
  )

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (isNativeMobileBridgeActive()) {
      event.preventDefault()
      if (mobileOriginState !== "unknown" && mobileOriginState !== "unavailable") {
        getMobileBridge().navOpenLink(buildAbsoluteHelpUrl(mobileOriginState, href))
        return
      }
      void resolveMobileHelpOrigin().then((origin) => {
        if (!origin) return
        setMobileOriginState(origin)
        getMobileBridge().navOpenLink(buildAbsoluteHelpUrl(origin, href))
      })
      return
    }
    if (typeof window !== "undefined") {
      rememberHelpReturnPath(`${window.location.pathname}${window.location.search}`)
    }
    onNavigate?.()
  }

  return (
    <>
      {" "}
      <Link
        href={href}
        data-help-learn-more={href}
        onClick={handleClick}
        className={linkClass}
      >
        {text}
      </Link>
    </>
  )
}
