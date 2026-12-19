"use client"

// Interactive carousel renderer for Markdown ```` ```carousel ```` / ````` ````carousel ````` fenced blocks
// separated by top-level `<!-- slide -->` comments (respecting nested code fences).
// Supports prev/next buttons, clickable dot indicators, keyboard ArrowLeft/ArrowRight navigation,
// touch horizontal swipe, and a one-click "Expand all / Carousel" toggle.
import { useRef, useState } from "react"
import { ChevronLeftIcon, ChevronRightIcon, GalleryHorizontalEndIcon, Rows3Icon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { cn } from "@/lib/utils"

const SLIDE_SEPARATOR_RE = /^\s*<!--\s*slide\s*-->\s*$/i
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/

/**
 * Split a `carousel` code block body on top-level `<!-- slide -->` markers while ignoring
 * markers that appear inside nested fenced code blocks.
 */
export function parseCarouselSlides(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n")
  const slides: string[] = []
  let current: string[] = []
  let activeFenceChar: "`" | "~" | null = null
  let activeFenceLen = 0

  for (const line of lines) {
    if (activeFenceChar) {
      current.push(line)
      const trimmed = line.trim()
      if (
        trimmed.length >= activeFenceLen &&
        trimmed.startsWith(activeFenceChar.repeat(activeFenceLen)) &&
        new RegExp(`^${activeFenceChar}{${activeFenceLen},}$`).test(trimmed)
      ) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      activeFenceChar = marker[0] as "`" | "~"
      activeFenceLen = marker.length
      current.push(line)
      continue
    }

    if (SLIDE_SEPARATOR_RE.test(line)) {
      const text = current.join("\n").trim()
      if (text) slides.push(text)
      current = []
      continue
    }

    current.push(line)
  }

  const tail = current.join("\n").trim()
  if (tail) slides.push(tail)
  return slides
}

export function MarkdownCarousel({
  raw,
  incomplete = false,
  renderSlide,
}: {
  raw: string
  incomplete?: boolean
  renderSlide: (markdown: string, index: number) => React.ReactNode
}) {
  const { t } = useI18n()
  const slides = parseCarouselSlides(raw)
  const [index, setIndex] = useState(0)
  const [expandedAll, setExpandedAll] = useState(false)
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null)

  if (slides.length === 0) {
    if (!incomplete) return null
    return (
      <div
        data-slot="markdown-carousel"
        className="my-3 rounded-2xl border border-border/60 bg-card px-4 py-6 text-center text-xs text-muted-foreground"
      >
        …
      </div>
    )
  }

  const total = slides.length
  const safeIndex = Math.max(0, Math.min(total - 1, index))
  const canPrev = safeIndex > 0
  const canNext = safeIndex < total - 1

  const goTo = (next: number) => {
    setIndex(Math.max(0, Math.min(total - 1, next)))
  }

  return (
    <section
      data-slot="markdown-carousel"
      aria-roledescription="carousel"
      aria-label={t("md.carouselAriaLabel")}
      tabIndex={0}
      onKeyDown={(e) => {
        if (expandedAll || total <= 1) return
        if (e.key === "ArrowLeft") {
          if (canPrev) {
            e.preventDefault()
            goTo(safeIndex - 1)
          }
        } else if (e.key === "ArrowRight") {
          if (canNext) {
            e.preventDefault()
            goTo(safeIndex + 1)
          }
        }
      }}
      className="my-3 overflow-hidden rounded-2xl border border-border/60 bg-card outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
        <span className="text-xs font-medium text-muted-foreground tabular-nums">
          {expandedAll
            ? t("md.carouselCount", { total })
            : `${safeIndex + 1} / ${total}`}
        </span>
        <div className="flex items-center gap-1">
          {total > 1 && (
            <button
              type="button"
              data-slot="carousel-toggle-expand"
              onClick={() => setExpandedAll((prev) => !prev)}
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
            >
              {expandedAll ? (
                <>
                  <GalleryHorizontalEndIcon className="size-3.5" aria-hidden="true" />
                  <span>{t("md.carouselCollapse")}</span>
                </>
              ) : (
                <>
                  <Rows3Icon className="size-3.5" aria-hidden="true" />
                  <span>{t("md.carouselExpandAll")}</span>
                </>
              )}
            </button>
          )}
          {!expandedAll && total > 1 && (
            <>
              <button
                type="button"
                data-slot="carousel-prev"
                disabled={!canPrev}
                aria-label={t("md.carouselPrev")}
                onClick={() => goTo(safeIndex - 1)}
                className="flex size-7 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
              >
                <ChevronLeftIcon className="size-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                data-slot="carousel-next"
                disabled={!canNext}
                aria-label={t("md.carouselNext")}
                onClick={() => goTo(safeIndex + 1)}
                className="flex size-7 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
              >
                <ChevronRightIcon className="size-4" aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      {expandedAll ? (
        <div className="divide-y divide-border/60">
          {slides.map((slide, idx) => (
            <div key={idx} data-slot="carousel-slide" className="space-y-2 p-4">
              {total > 1 && (
                <div className="text-xs font-medium text-muted-foreground tabular-nums">
                  {idx + 1} / {total}
                </div>
              )}
              <div className="[&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
                {renderSlide(slide, idx)}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div
          data-slot="carousel-slide"
          onTouchStart={(e) => {
            const touch = e.touches[0]
            if (!touch) return
            swipeStartRef.current = { x: touch.clientX, y: touch.clientY }
          }}
          onTouchEnd={(e) => {
            const start = swipeStartRef.current
            swipeStartRef.current = null
            const touch = e.changedTouches[0]
            if (!start || !touch || total <= 1) return
            const dx = touch.clientX - start.x
            const dy = touch.clientY - start.y
            if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.2) return
            if (dx < 0 && canNext) goTo(safeIndex + 1)
            else if (dx > 0 && canPrev) goTo(safeIndex - 1)
          }}
          className="p-4 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
        >
          {renderSlide(slides[safeIndex] ?? "", safeIndex)}
        </div>
      )}

      {!expandedAll && total > 1 && (
        <div
          className="flex items-center justify-center gap-1.5 pb-3"
          role="tablist"
          aria-label={t("md.carouselAriaLabel")}
        >
          {slides.map((_, idx) => {
            const active = idx === safeIndex
            return (
              <button
                key={idx}
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={t("md.carouselSlide", { index: idx + 1, total })}
                onClick={() => goTo(idx)}
                className={cn(
                  "h-1.5 cursor-pointer rounded-full transition-all duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
                  active
                    ? "w-4 bg-foreground"
                    : "w-1.5 bg-foreground/25 hover:bg-foreground/45"
                )}
              />
            )
          })}
        </div>
      )}
    </section>
  )
}
