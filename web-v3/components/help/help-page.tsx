"use client"

// Editorial Help Center article renderer modeled on Tokens Anywhere's DocsPage:
//   - Group breadcrumb, display heading, lead description, optional action buttons
//   - Structured blocks (prose with inline code & bold UI paths, tables, steps, callouts,
//     cards, non-exclusive <details> FAQs, theme-matched real UI figures, and technical disclosures)
//   - Sticky "On this page" TOC with IntersectionObserver scrollspy + aria-current="true"
//   - Borderless rounded-card Previous / Next pagination at the bottom

import Link from "next/link"
import { Fragment, useEffect, useMemo, useState, type MouseEvent } from "react"
import { ArrowLeftIcon, ArrowRightIcon, ExternalLinkIcon, PlusIcon } from "lucide-react"

import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { APP_CONFIG } from "@/lib/config"
import { getHelpArticle } from "@/lib/help"
import { HELP_PAGES } from "@/lib/help/nav"
import type { HelpBlock, HelpPageId } from "@/lib/help/types"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { cn } from "@/lib/utils"

function handleDesktopExternalClick(event: MouseEvent<HTMLAnchorElement>, href: string) {
  const bridge = getDesktopBridge()
  if (!bridge) return
  event.preventDefault()
  void bridge.openExternal(href)
}

/** Renders inline `code` spans within a fragment (e.g. inside **bold** labels). */
function renderInlineCode(text: string) {
  const segments = text.split(/(`[^`]+`)/g)
  if (segments.length === 1) return text
  return segments.map((segment, index) =>
    segment.startsWith("`") && segment.endsWith("`") && segment.length > 2 ? (
      <code
        key={index}
        className="rounded-md bg-surface-raised px-1.5 py-0.5 font-mono text-[0.875em] break-words text-foreground"
      >
        {segment.slice(1, -1)}
      </code>
    ) : (
      <Fragment key={index}>{segment}</Fragment>
    ),
  )
}

/** Renders inline `code`, **bold UI labels**, and [links](url) safely without dangerouslySetInnerHTML. */
export function HelpRichText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((?:https?:\/\/[^)\s]+|\/[^)\s]*)\))/g)
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
          return (
            <code
              key={index}
              className="rounded-md bg-surface-raised px-1.5 py-0.5 font-mono text-[0.875em] break-words text-foreground"
            >
              {part.slice(1, -1)}
            </code>
          )
        }
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
          return (
            <strong key={index} className="font-medium text-foreground">
              {renderInlineCode(part.slice(2, -2))}
            </strong>
          )
        }
        const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\)$/.exec(part)
        if (linkMatch) {
          const [, label, href] = linkMatch
          const isExternal = /^https?:\/\//i.test(href!)
          const linkClass =
            "font-medium text-foreground underline decoration-border-strong underline-offset-4 transition-colors hover:decoration-foreground focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          if (isExternal) {
            return (
              <a
                key={index}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => handleDesktopExternalClick(e, href!)}
                className={linkClass}
              >
                {renderInlineCode(label!)}
              </a>
            )
          }
          return (
            <Link key={index} href={href!} className={linkClass}>
              {renderInlineCode(label!)}
            </Link>
          )
        }
        return <Fragment key={index}>{part}</Fragment>
      })}
    </>
  )
}

function HelpBlockView({ block }: { block: HelpBlock }) {
  const { t } = useI18n()

  switch (block.type) {
    case "prose":
      return (
        <p className="text-base leading-[1.75] text-pretty text-foreground-secondary">
          <HelpRichText text={block.text} />
        </p>
      )

    case "bullets":
      return (
        <ul className="space-y-3 pl-5 text-base leading-[1.75] text-foreground-secondary list-disc marker:text-muted-foreground/70">
          {block.items.map((item) => (
            <li key={item} className="pl-1 text-pretty">
              <HelpRichText text={item} />
            </li>
          ))}
        </ul>
      )

    case "steps":
      return (
        <ol className="space-y-5">
          {block.items.map((step, index) => (
            <li
              key={step.title}
              className="flex items-start gap-4 rounded-2xl bg-card px-5 py-4"
            >
              <span className="mt-0.5 shrink-0 font-mono text-xs font-medium text-muted-foreground tabular-nums">
                {String(index + 1).padStart(2, "0")}
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="space-y-1">
                  <h3 className="text-base font-semibold tracking-tight text-foreground">
                    {step.title}
                  </h3>
                  <p className="text-sm leading-relaxed text-pretty text-foreground-secondary">
                    <HelpRichText text={step.body} />
                  </p>
                </div>
                {step.code && (
                  <div className="flex items-center gap-2 rounded-xl bg-background py-1.5 pr-1.5 pl-3.5">
                    <code className="min-w-0 flex-1 overflow-x-auto font-mono text-xs text-foreground">
                      {step.code}
                    </code>
                    <CopyButton
                      value={step.code}
                      copyLabel={t("common.copy")}
                      copyFailedLabel={t("common.copyFailed")}
                    />
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )

    case "table":
      return (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                {block.head.map((cell, index) => (
                  <TableHead
                    key={index}
                    className="font-normal text-muted-foreground first:pl-0 last:pr-0"
                  >
                    {cell}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {block.rows.map((row, rowIndex) => (
                <TableRow key={rowIndex} className="hover:bg-transparent">
                  {row.map((cell, cellIndex) => (
                    <TableCell
                      key={cellIndex}
                      className="py-3.5 align-top leading-relaxed whitespace-normal text-foreground-secondary first:pl-0 first:text-foreground last:pr-0"
                    >
                      <HelpRichText text={cell} />
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )

    case "callout":
      return (
        <aside
          className={cn(
            "rounded-2xl bg-card px-5 py-4",
            block.tone === "caution" && "border border-warning/35"
          )}
        >
          {block.title && (
            <p className="mb-1.5 text-sm font-semibold text-foreground">
              {block.title}
            </p>
          )}
          <p className="text-sm leading-relaxed text-pretty text-foreground-secondary">
            <HelpRichText text={block.text} />
          </p>
        </aside>
      )

    case "cards":
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          {block.items.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="group flex flex-col gap-2 rounded-card bg-card p-5 transition-colors hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <span className="flex items-center justify-between gap-3 font-medium text-foreground">
                <span className="inline-flex min-w-0 items-center gap-2">
                  {item.agentIds && item.agentIds.length > 0 && (
                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      {item.agentIds.map((agentId) => (
                        <AgentIcon
                          key={agentId}
                          agent={agentId}
                          className="size-4 text-foreground"
                        />
                      ))}
                    </span>
                  )}
                  <span className="truncate">{item.title}</span>
                </span>
                <ArrowRightIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
                />
              </span>
              <span className="text-sm leading-relaxed text-foreground-secondary">
                {item.body}
              </span>
            </Link>
          ))}
        </div>
      )

    case "faq":
      return (
        <div className="border-t border-border">
          {block.items.map((item) => (
            <details
              key={item.question}
              open={item.defaultOpen}
              className="aa-changelog-details group border-b border-border"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-6 rounded-md py-4 text-base font-medium text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden">
                <span>{item.question}</span>
                <span className="grid size-6 shrink-0 place-items-center rounded-full bg-card">
                  <PlusIcon
                    aria-hidden="true"
                    className="size-3.5 text-foreground transition-transform duration-200 group-open:rotate-45 motion-reduce:transition-none"
                  />
                </span>
              </summary>
              <p className="pr-10 pb-5 text-sm leading-relaxed text-pretty text-foreground-secondary">
                <HelpRichText text={item.answer} />
              </p>
            </details>
          ))}
        </div>
      )

    case "disclosure":
      return (
        <details className="aa-changelog-details group rounded-2xl bg-card px-5">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 text-sm font-medium text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden">
            <span>{block.summary}</span>
            <PlusIcon
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-45 motion-reduce:transition-none"
            />
          </summary>
          <div className="space-y-3 pb-5 text-sm leading-relaxed text-foreground-secondary">
            {block.paragraphs.map((p) => (
              <p key={p} className="text-pretty">
                <HelpRichText text={p} />
              </p>
            ))}
          </div>
        </details>
      )

    case "code":
      return (
        <div className="rounded-2xl bg-card p-3">
          <div className="flex items-center justify-between gap-2 pb-1.5">
            <span className="text-xs text-muted-foreground">
              {block.label ?? ""}
            </span>
            <CopyButton
              value={block.code}
              copyLabel={t("common.copy")}
              copyFailedLabel={t("common.copyFailed")}
            />
          </div>
          <pre tabIndex={0} className="overflow-x-auto rounded-xl bg-background px-3.5 py-2.5 font-mono text-xs leading-relaxed text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
            <code>{block.code}</code>
          </pre>
        </div>
      )

    case "figure":
      return (
        <figure className="space-y-2.5">
          <div className="rounded-card bg-card p-2 sm:p-3">
            <div className="overflow-hidden rounded-2xl border border-border/60 bg-background">
              {/* Theme-matched real UI screenshots switch cleanly without JS hydration flicker */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={block.srcDark}
                alt={block.alt}
                className="hidden w-full object-cover dark:block"
              />
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={block.srcLight}
                alt={block.alt}
                className="block w-full object-cover dark:hidden"
              />
            </div>
          </div>
          {block.caption && (
            <figcaption className="px-1 text-xs leading-relaxed text-muted-foreground">
              {block.caption}
            </figcaption>
          )}
        </figure>
      )

    case "agentList":
      return (
        <ul className="divide-y divide-border rounded-card bg-card px-5">
          {block.items.map((agent) => (
            <li
              key={agent.id}
              className="flex items-start gap-3.5 py-4 text-sm"
            >
              <AgentIcon
                agent={agent.id}
                name={agent.name}
                className="mt-0.5 size-4 shrink-0 text-foreground"
              />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium text-foreground">{agent.name}</p>
                <p className="leading-relaxed text-foreground-secondary">
                  <HelpRichText text={agent.summary} />
                </p>
              </div>
            </li>
          ))}
        </ul>
      )
  }
}

function PagePaginationLink({
  href,
  label,
  back = false,
  children,
}: {
  href: string
  label: string
  back?: boolean
  children: React.ReactNode
}) {
  return (
    <Link
      href={href}
      className={cn(
        "group flex flex-col gap-1 rounded-card bg-card p-5 transition-colors hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        !back && "text-right sm:col-start-2"
      )}
    >
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        className={cn(
          "flex items-center gap-2 text-sm font-medium text-foreground",
          back ? "justify-start" : "justify-end"
        )}
      >
        {back && (
          <ArrowLeftIcon
            aria-hidden="true"
            className="size-4 text-muted-foreground transition-transform group-hover:-translate-x-0.5 motion-reduce:transition-none"
          />
        )}
        <span>{children}</span>
        {!back && (
          <ArrowRightIcon
            aria-hidden="true"
            className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
          />
        )}
      </span>
    </Link>
  )
}

export function HelpArticleView({ id }: { id: HelpPageId }) {
  const { t, locale } = useI18n()
  const article = getHelpArticle(locale, id)
  const pageIndex = HELP_PAGES.findIndex((p) => p.id === id)
  const pageMeta = pageIndex >= 0 ? HELP_PAGES[pageIndex] : undefined
  const previous = pageIndex > 0 ? HELP_PAGES[pageIndex - 1] : undefined
  const next = pageIndex >= 0 ? HELP_PAGES[pageIndex + 1] : undefined

  const sectionIds = useMemo(
    () => article.sections.map((section) => section.id),
    [article.sections]
  )
  const [activeSectionId, setActiveSectionId] = useState<string>(
    sectionIds[0] ?? ""
  )

  useEffect(() => {
    document.title = `${article.title} — ${APP_CONFIG.brandName}`
  }, [article.title])

  // Ensure direct `#section` deep links (including from settings modals) scroll cleanly into view.
  useEffect(() => {
    if (typeof window === "undefined") return
    const syncHash = () => {
      const rawHash = window.location.hash.replace(/^#/, "")
      if (!rawHash) return
      const targetId = decodeURIComponent(rawHash)
      if (!sectionIds.includes(targetId)) return
      const el = document.getElementById(targetId)
      if (!el) return
      setActiveSectionId(targetId)
      requestAnimationFrame(() => {
        el.scrollIntoView({ behavior: "auto", block: "start" })
      })
    }
    syncHash()
    window.addEventListener("hashchange", syncHash)
    return () => window.removeEventListener("hashchange", syncHash)
  }, [id, sectionIds])

  // Accessible scrollspy for the right-hand "On this page" TOC (Modern Web Guidance).
  useEffect(() => {
    if (sectionIds.length === 0 || typeof IntersectionObserver === "undefined") {
      return
    }
    const visibleIds = new Set<string>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visibleIds.add(entry.target.id)
          else visibleIds.delete(entry.target.id)
        }
        const firstVisible = sectionIds.find((secId) => visibleIds.has(secId))
        if (firstVisible) setActiveSectionId(firstVisible)
      },
      { rootMargin: "-15% 0px -65% 0px", threshold: 0 }
    )

    for (const secId of sectionIds) {
      const el = document.getElementById(secId)
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
  }, [sectionIds])

  const effectiveActiveId = sectionIds.includes(activeSectionId)
    ? activeSectionId
    : (sectionIds[0] ?? "")

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-12 xl:grid-cols-[minmax(0,1fr)_188px]">
      <article className="max-w-[740px] min-w-0">
        {pageMeta && (
          <p className="text-sm text-muted-foreground">
            {t(pageMeta.groupKey)}
          </p>
        )}

        <div className="mt-2 flex flex-wrap items-center gap-3">
          {article.agentIds && article.agentIds.length > 0 && (
            <span className="inline-flex items-center gap-2">
              {article.agentIds.map((agentId) => (
                <AgentIcon
                  key={agentId}
                  agent={agentId}
                  className="size-7 text-foreground"
                />
              ))}
            </span>
          )}
          <h1 className="font-heading text-3xl leading-[1.15] font-semibold tracking-tight text-foreground sm:text-4xl">
            {article.title}
          </h1>
        </div>

        <p className="mt-4 text-base leading-[1.7] text-pretty text-foreground-secondary sm:text-lg">
          <HelpRichText text={article.description} />
        </p>

        {article.actions && article.actions.length > 0 && (
          <div className="mt-6 flex flex-wrap items-center gap-3">
            {article.actions.map((action) => {
              const isExternal = /^https?:\/\//i.test(action.href)
              return (
                <Button
                  key={action.href}
                  variant={action.variant === "outline" ? "outline" : "default"}
                  size="default"
                  nativeButton={false}
                  render={
                    isExternal ? (
                      <a
                        href={action.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => handleDesktopExternalClick(e, action.href)}
                      />
                    ) : (
                      <Link href={action.href} />
                    )
                  }
                >
                  <span>{action.label}</span>
                  {isExternal ? (
                    <ExternalLinkIcon className="size-4" />
                  ) : action.variant !== "outline" ? (
                    <ArrowRightIcon className="size-4" />
                  ) : null}
                </Button>
              )
            })}
          </div>
        )}

        <div>
          {article.sections.map((section) => (
            <section
              key={section.id}
              id={section.id}
              tabIndex={-1}
              className="scroll-mt-24 pt-12 focus:outline-none"
            >
              <h2 className="font-heading text-2xl leading-tight font-semibold tracking-tight text-foreground">
                <a
                  href={`#${section.id}`}
                  className="rounded-sm hover:underline hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {section.title}
                </a>
              </h2>
              <div className="mt-4 flex flex-col gap-5">
                {section.blocks.map((block, index) => (
                  <HelpBlockView key={index} block={block} />
                ))}
              </div>
            </section>
          ))}
        </div>

        <nav
          aria-label={t("help.navAria")}
          className="mt-16 grid gap-3 border-t border-border pt-8 sm:grid-cols-2"
        >
          {previous ? (
            <PagePaginationLink
              href={previous.href}
              label={t("help.previous")}
              back
            >
              {t(previous.titleKey)}
            </PagePaginationLink>
          ) : (
            <span />
          )}
          {next && (
            <PagePaginationLink href={next.href} label={t("help.next")}>
              {t(next.titleKey)}
            </PagePaginationLink>
          )}
        </nav>
      </article>

      {article.sections.length > 0 && (
        <aside className="max-xl:hidden">
          <div className="sticky top-[84px]">
            <p className="text-xs font-medium text-muted-foreground">
              {t("help.tocTitle")}
            </p>
            <ul className="mt-3 flex flex-col gap-2 text-sm">
              {article.sections.map((section) => {
                const isActive = effectiveActiveId === section.id
                return (
                  <li key={section.id}>
                    <a
                      href={`#${section.id}`}
                      aria-current={isActive ? "true" : undefined}
                      onClick={() => setActiveSectionId(section.id)}
                      className={cn(
                        "block border-l-2 py-0.5 pl-3 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        isActive
                          ? "border-foreground font-medium text-foreground"
                          : "border-transparent text-muted-foreground hover:border-border-strong hover:text-foreground"
                      )}
                    >
                      {section.title}
                    </a>
                  </li>
                )
              })}
            </ul>
          </div>
        </aside>
      )}
    </div>
  )
}
