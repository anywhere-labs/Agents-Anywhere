"use client"

// Standalone Help Center frame modeled on Tokens Anywhere's DocsShell + Anywhere UI:
// reachable both when signed out (from `/sign-in`) and when signed in or offline on Desktop
// (from the bottom-left sidebar menu and ⌘K), with instant offline search and clean return path.

import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useMemo, useState, useSyncExternalStore } from "react"
import { ArrowLeftIcon, MoonIcon, SearchIcon, SunIcon, XIcon } from "lucide-react"
import { useTheme } from "next-themes"

import { BrandWordmark } from "@/components/brand-wordmark"
import { useHelpReturnPath } from "@/components/help/help-return"
import { useI18n } from "@/components/i18n-provider"
import { LanguageButton } from "@/components/language-menu"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { APP_CONFIG } from "@/lib/config"
import { searchHelpContent } from "@/lib/help"
import { HELP_NAV, HELP_PAGES, normalizeHelpPath } from "@/lib/help/nav"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

function HelpNavLink({
  href,
  active,
  children,
}: {
  href: string
  active: boolean
  children: React.ReactNode
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex h-9 items-center rounded-xl px-3 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        "aria-[current=page]:bg-surface-raised aria-[current=page]:font-medium aria-[current=page]:text-foreground"
      )}
    >
      {children}
    </Link>
  )
}

export function HelpShell({ children }: { children: React.ReactNode }) {
  const { t, locale } = useI18n()
  const { resolvedTheme, setTheme } = useTheme()
  const pathname = usePathname()
  const router = useRouter()
  const returnPath = useHelpReturnPath()
  const { activeAccount } = useWorkbench()
  const [query, setQuery] = useState("")

  const currentPath = normalizeHelpPath(pathname)
  const isFromSignIn = Boolean(returnPath && returnPath.startsWith("/sign-in"))
  const desktop = useSyncExternalStore(
    () => () => {},
    () => isDesktopApp(),
    () => false
  )
  const canReturnToWorkbench = Boolean(activeAccount || desktop)

  const backHref = returnPath ?? (canReturnToWorkbench ? "/" : "/sign-in")
  const backLabel = isFromSignIn
    ? t("help.backToSignIn")
    : returnPath || canReturnToWorkbench
      ? t("help.backToWorkbench")
      : t("help.backToSignIn")

  const searchHits = useMemo(() => searchHelpContent(locale, query, 8), [locale, query])
  const searching = query.trim().length > 0

  const handleJump = (href: string) => {
    setQuery("")
    router.push(href)
  }

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="desktop-drag max-xl:desktop-mac-standalone-header desktop-win-header-end sticky top-0 z-30 border-b border-border/60 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 w-full max-w-[1200px] items-center justify-between gap-3 px-5 sm:px-8 lg:px-10">
          <div className="desktop-no-drag flex min-w-0 items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="-ml-3 px-3"
              nativeButton={false}
              render={<Link href={backHref} />}
            >
              <ArrowLeftIcon className="size-3.5" />
              <span className="truncate">{backLabel}</span>
            </Button>
            <span className="hidden text-muted-foreground/45 sm:inline" aria-hidden="true">
              /
            </span>
            <Link
              href="/help"
              className="hidden items-center gap-2 rounded-md px-1.5 py-1 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
            >
              <BrandWordmark name={APP_CONFIG.brandName} className="text-base" />
              <span className="text-sm font-medium text-muted-foreground">
                {t("help.brandSuffix")}
              </span>
            </Link>
          </div>
          <div className="desktop-no-drag flex shrink-0 items-center gap-1.5">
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

      <div className="mx-auto grid w-full max-w-[1200px] flex-1 grid-cols-[minmax(0,1fr)] gap-8 px-5 pt-8 pb-20 sm:px-8 lg:grid-cols-[224px_minmax(0,1fr)] lg:gap-12 lg:px-10 lg:pt-10">
        <nav
          aria-label={t("help.navAria")}
          className="flex flex-col gap-5 lg:sticky lg:top-[84px] lg:max-h-[calc(100dvh-104px)] lg:self-start lg:overflow-y-auto lg:pr-1"
        >
          {/* Offline instant keyword search across all pages & sections */}
          <div className="relative">
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("help.searchPlaceholder")}
              aria-label={t("help.searchPlaceholder")}
              className="h-9 rounded-full bg-card pr-8 pl-8.5 text-sm border-transparent focus-visible:border-border-strong"
            />
            {searching && (
              <button
                type="button"
                aria-label={t("help.searchClear")}
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>

          {searching ? (
            <div
              role="region"
              aria-label={t("help.searchResultsAria")}
              className="space-y-1.5"
            >
              {searchHits.length === 0 ? (
                <p className="px-2 py-3 text-sm text-muted-foreground">
                  {t("help.searchEmpty")}
                </p>
              ) : (
                <ul className="space-y-1">
                  {searchHits.map((hit) => (
                    <li key={hit.key}>
                      <button
                        type="button"
                        onClick={() => handleJump(hit.href)}
                        className="flex w-full flex-col gap-0.5 rounded-xl px-3 py-2 text-left transition-colors hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        <span className="text-sm font-medium text-foreground">
                          {hit.sectionTitle ?? hit.pageTitle}
                        </span>
                        {hit.sectionTitle && (
                          <span className="text-xs text-muted-foreground">
                            {hit.pageTitle}
                          </span>
                        )}
                        <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {hit.snippet}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <>
              {/* Compact horizontal scrolling pill row on mobile & tablet */}
              <div className="no-scrollbar -mx-1 overflow-x-auto overscroll-x-contain px-1 pb-1 lg:hidden">
                <ul className="flex items-center gap-1">
                  {HELP_PAGES.map((page) => (
                    <li key={page.href}>
                      <HelpNavLink
                        href={page.href}
                        active={currentPath === page.href}
                      >
                        {t(page.titleKey)}
                      </HelpNavLink>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Grouped vertical sidebar navigation on desktop */}
              <div className="flex flex-col gap-7 max-lg:hidden">
                {HELP_NAV.map((group) => (
                  <div key={group.titleKey}>
                    <p className="px-3 text-xs font-medium text-muted-foreground">
                      {t(group.titleKey)}
                    </p>
                    <ul className="mt-2 flex flex-col gap-0.5">
                      {group.items.map((item) => (
                        <li key={item.href}>
                          <HelpNavLink
                            href={item.href}
                            active={currentPath === item.href}
                          >
                            {t(item.titleKey)}
                          </HelpNavLink>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </>
          )}
        </nav>

        <main className="min-w-0">{children}</main>
      </div>

      <footer className="border-t border-border/60">
        <div className="mx-auto flex w-full max-w-[1200px] flex-wrap items-center justify-between gap-4 px-5 py-6 text-xs text-muted-foreground sm:px-8 lg:px-10">
          <span>{t("help.footerNote")}</span>
          <div className="flex flex-wrap items-center gap-5">
            <Link
              href={backHref}
              className="underline-offset-4 transition-colors hover:text-foreground hover:underline"
            >
              {backLabel}
            </Link>
            <Link
              href="/terms"
              className="underline-offset-4 transition-colors hover:text-foreground hover:underline"
            >
              {t("terms.title")}
            </Link>
            <Link
              href="/privacy"
              className="underline-offset-4 transition-colors hover:text-foreground hover:underline"
            >
              {t("privacy.title")}
            </Link>
          </div>
        </div>
      </footer>
    </div>
  )
}
