"use client"
import { isImeComposing } from "@/lib/ui/ime"

// High-performance code & text viewer for FilePreview and DrivePreview:
// - Guarded syntax highlighting (Shiki disabled past line/char/line-length caps to prevent main-thread stalls).
// - True windowed line virtualization for large unwrapped files (> 250 lines) and chunked `content-visibility: auto`
//   for wrapped mode, keeping DOM node counts tiny even on 30,000-line files.
// - Sticky tabular line numbers, click-to-highlight line, `#L123` scroll-to-line jump, `Cmd/Ctrl+F` in-file search,
//   word-wrap toggle, and "Load more" pagination for truncated > 1 MiB files.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ChevronDownIcon,
  ChevronUpIcon,
  LoaderCircleIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { CodeBlock, CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import { cn } from "@/lib/utils"
import { languageForPath } from "@/lib/workbench/file-lang"
import {
  findLineMatches,
  shouldHighlightCode,
  type FileSearchResult,
} from "@/lib/workbench/file-preview-utils"
import { formatSize } from "@/lib/workbench/time"

const LINE_HEIGHT_PX = 24
const VIRTUALIZE_LINE_THRESHOLD = 250
const OVERSCAN_LINES = 30
const WRAP_CHUNK_SIZE = 50

export function canFindInFile(container: HTMLElement | null, target: EventTarget | null) {
  const focus = document.activeElement
  const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
  return !!(
    focus &&
    container?.contains(focus) &&
    !focus.closest(editable) &&
    !(target instanceof Element && target.closest(editable)) &&
    !document.querySelector('[role="dialog"][aria-modal="true"]')
  )
}

function resolveActiveHitLocation(
  matches: FileSearchResult["matches"],
  totalHits: number,
  flatIdx: number
): { lineIndex: number; rangeIndex: number } | null {
  if (totalHits === 0) return null
  let remaining = flatIdx
  for (const m of matches) {
    if (remaining < m.ranges.length) {
      return { lineIndex: m.lineIndex, rangeIndex: remaining }
    }
    remaining -= m.ranges.length
  }
  return null
}

function renderTextWithSearchMarks(
  line: string,
  ranges: ReadonlyArray<[number, number]>,
  activeRangeIdx: number
): React.ReactNode {
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (let i = 0; i < ranges.length; i++) {
    const [start, end] = ranges[i]!
    if (start > cursor) parts.push(line.slice(cursor, start))
    const isActive = i === activeRangeIdx
    parts.push(
      <mark
        key={i}
        className={cn(
          "rounded-[2px] px-0 text-foreground",
          isActive
            ? "bg-warning/45 ring-1 ring-warning/75 dark:bg-warning/40 dark:text-foreground"
            : "bg-warning/20 dark:bg-warning/20"
        )}
      >
        {line.slice(start, end)}
      </mark>
    )
    cursor = end
  }
  if (cursor < line.length) parts.push(line.slice(cursor))
  return parts.length > 0 ? parts : "\n"
}

/**
 * Guarded single-block highlighted text component (shared with DrivePreview).
 * Falls back to plain text past line/size/line-length caps so huge or minified files never freeze the UI.
 */
export function HighlightedText({
  text,
  path,
  lineNumbers = false,
  wrap = false,
}: {
  text: string
  path: string
  lineNumbers?: boolean
  wrap?: boolean
}) {
  const normalized = useMemo(() => (text.endsWith("\n") ? text.slice(0, -1) : text), [text])
  const lines = useMemo(() => normalized.split("\n"), [normalized])
  const guard = useMemo(() => shouldHighlightCode(normalized, lines), [lines, normalized])
  const lang = guard.allowed ? languageForPath(path) : ""
  const highlighted = useHighlightedCode(lang ? normalized : "", lang)

  return (
    <CodeBlock size="sm" className="rounded-2xl border-0 bg-background">
      <CodeBlockContent lineNumbers={lineNumbers} wrap={wrap} className="text-xs">
        {lines.map((line, i) => (
          <CodeBlockLine key={i}>{lang ? (highlighted[i] ?? line) : line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

export interface CodeFileViewerProps {
  text: string
  path: string
  /** Optional language override (e.g. `"json"` for formatted JSON view). */
  languageOverride?: string
  /** 1-based line number to jump to & highlight (e.g. from `#L123` link). */
  targetLine?: number
  /** Monotonic nonce bumped when re-jumping to a line in an already-open tab. */
  lineNonce?: number
  wrap?: boolean
  searchOpen?: boolean
  onSearchOpenChange?: (open: boolean) => void
  /** Partial file pagination metadata when `!eof`. */
  eof?: boolean
  loadedBytes?: number
  totalBytes?: number
  loadingMore?: boolean
  onLoadMore?: () => void
  className?: string
}

export const CodeFileViewer = memo(function CodeFileViewer({
  text,
  path,
  languageOverride,
  targetLine,
  lineNonce = 0,
  wrap = false,
  searchOpen = false,
  onSearchOpenChange,
  eof = true,
  loadedBytes,
  totalBytes,
  loadingMore = false,
  onLoadMore,
  className,
}: CodeFileViewerProps) {
  const { t } = useI18n()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const normalized = useMemo(() => (text.endsWith("\n") ? text.slice(0, -1) : text), [text])
  const lines = useMemo(() => (normalized.length === 0 ? [""] : normalized.split("\n")), [normalized])
  const guard = useMemo(() => shouldHighlightCode(normalized, lines), [lines, normalized])
  const language = guard.allowed ? (languageOverride ?? languageForPath(path)) : ""
  const highlighted = useHighlightedCode(language ? normalized : "", language)

  const [pinnedLine, setPinnedLine] = useState<number | null>(targetLine ?? null)
  const [query, setQuery] = useState("")
  const [activeHitFlatIdx, setActiveHitFlatIdx] = useState(0)

  // Virtual window state (used when !wrap && lines.length > VIRTUALIZE_LINE_THRESHOLD)
  const useVirtual = !wrap && lines.length > VIRTUALIZE_LINE_THRESHOLD
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(640)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight)
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const searchResult: FileSearchResult = useMemo(
    () => (searchOpen && query.trim() ? findLineMatches(lines, query) : { matches: [], totalHits: 0, byLine: new Map() }),
    [lines, query, searchOpen]
  )

  const clampedHitIdx =
    searchResult.totalHits > 0
      ? ((activeHitFlatIdx % searchResult.totalHits) + searchResult.totalHits) % searchResult.totalHits
      : 0

  // Resolve flat hit index -> { lineIndex, rangeIndex }
  const activeHitLocation = resolveActiveHitLocation(
    searchResult.matches,
    searchResult.totalHits,
    clampedHitIdx
  )
  const activeHitLineIndex = activeHitLocation?.lineIndex ?? -1

  const scrollToLine = useCallback(
    (oneBasedLine: number) => {
      const el = scrollRef.current
      if (!el) return
      const clamped = Math.max(1, Math.min(lines.length, Math.floor(oneBasedLine)))
      if (useVirtual) {
        const targetTop = Math.max(0, (clamped - 1) * LINE_HEIGHT_PX - Math.floor(el.clientHeight / 3))
        el.scrollTop = targetTop
        setScrollTop(targetTop)
        return
      }
      const row = el.querySelector<HTMLElement>(`[data-line="${clamped}"]`)
      if (row) {
        row.scrollIntoView({ block: "center", behavior: "auto" })
      }
    },
    [lines.length, useVirtual]
  )

  // Jump to targetLine whenever opened with `#L123` or lineNonce increments.
  useEffect(() => {
    if (!targetLine || targetLine < 1) return
    const frame = requestAnimationFrame(() => {
      setPinnedLine(targetLine)
      scrollToLine(targetLine)
    })
    return () => cancelAnimationFrame(frame)
  }, [lineNonce, scrollToLine, targetLine])

  // Focus search input when opened.
  useEffect(() => {
    if (searchOpen) {
      const frame = requestAnimationFrame(() => {
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [searchOpen])

  // Auto-scroll to active search match.
  useEffect(() => {
    if (activeHitLineIndex < 0) return
    const frame = requestAnimationFrame(() => {
      scrollToLine(activeHitLineIndex + 1)
    })
    return () => cancelAnimationFrame(frame)
  }, [activeHitLineIndex, clampedHitIdx, scrollToLine])

  const stepMatch = (delta: number) => {
    if (searchResult.totalHits === 0) return
    setActiveHitFlatIdx((prev) => (prev + delta + searchResult.totalHits) % searchResult.totalHits)
  }

  const gutterDigits = Math.max(3, String(lines.length).length)
  const gutterWidthStyle = { minWidth: `${gutterDigits + 2}ch` }

  const startIndex = useVirtual
    ? Math.max(0, Math.floor(scrollTop / LINE_HEIGHT_PX) - OVERSCAN_LINES)
    : 0
  const endIndex = useVirtual
    ? Math.min(lines.length, Math.ceil((scrollTop + viewportHeight) / LINE_HEIGHT_PX) + OVERSCAN_LINES)
    : lines.length

  const renderLineRow = (lineIndex: number) => {
    const lineNo = lineIndex + 1
    const rawLine = lines[lineIndex] ?? ""
    const isHighlightedRow = pinnedLine === lineNo
    const ranges = searchResult.byLine.get(lineIndex)
    const activeRangeIdx =
      activeHitLocation && activeHitLocation.lineIndex === lineIndex ? activeHitLocation.rangeIndex : -1

    let contentNode: React.ReactNode
    if (ranges && ranges.length > 0) {
      contentNode = renderTextWithSearchMarks(rawLine, ranges, activeRangeIdx)
    } else if (language) {
      const tokens = highlighted[lineIndex]
      contentNode = tokens === undefined || tokens === "" ? "\n" : tokens
    } else {
      contentNode = rawLine === "" ? "\n" : rawLine
    }

    return (
      <div
        key={lineIndex}
        data-line={lineNo}
        data-highlighted-line={isHighlightedRow ? "true" : undefined}
        className={cn(
          "flex font-mono text-sm leading-6 border-l-2 border-transparent",
          wrap ? "min-h-6 items-start" : "h-6 items-center",
          isHighlightedRow && "bg-card border-foreground"
        )}
      >
        <button
          type="button"
          tabIndex={-1}
          onClick={() => setPinnedLine((cur) => (cur === lineNo ? null : lineNo))}
          style={gutterWidthStyle}
          className={cn(
            "sticky left-0 z-10 shrink-0 cursor-pointer self-stretch pr-3 pl-3 text-xs text-right tabular-nums select-none",
            isHighlightedRow
              ? "bg-card font-semibold text-foreground"
              : "bg-background/95 text-muted-foreground/80 hover:text-foreground"
          )}
        >
          {lineNo}
        </button>
        <span
          className={cn(
            "min-w-0 flex-1 pr-4 pl-1",
            wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre"
          )}
        >
          {contentNode}
        </span>
      </div>
    )
  }

  return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
          if (e.defaultPrevented || !canFindInFile(e.currentTarget, e.target)) return
          e.preventDefault()
          onSearchOpenChange?.(true)
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        }
      }}
    >
      {searchOpen && (
        <div
          data-slot="code-preview-find-bar"
          className="flex shrink-0 items-center gap-1.5 mx-4 my-2 rounded-full bg-card pl-4 pr-2 py-1.5"
        >
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveHitFlatIdx(0)
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === "Enter") {
                e.preventDefault()
                stepMatch(e.shiftKey ? -1 : 1)
              } else if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                setQuery("")
                onSearchOpenChange?.(false)
              }
            }}
            placeholder={t("preview.findPlaceholder")}
            aria-label={t("preview.findInFile")}
            spellCheck={false}
            className="h-7 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {query.trim() && (
            <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
              {searchResult.totalHits > 0
                ? t("preview.findMatches", { current: clampedHitIdx + 1, total: searchResult.totalHits })
                : t("preview.findNoMatches")}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={searchResult.totalHits === 0}
            aria-label={t("preview.findPrev")}
            onClick={() => stepMatch(-1)}
          >
            <ChevronUpIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={searchResult.totalHits === 0}
            aria-label={t("preview.findNext")}
            onClick={() => stepMatch(1)}
          >
            <ChevronDownIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("common.close")}
            onClick={() => {
              setQuery("")
              onSearchOpenChange?.(false)
            }}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      )}

      {!guard.allowed && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span>{t("preview.largeFilePlain")}</span>
          <span className="tabular-nums">{lines.length.toLocaleString()} lines</span>
        </div>
      )}

      <div
        ref={scrollRef}
        tabIndex={0}
        onScroll={(e) => {
          if (useVirtual) {
            setScrollTop(e.currentTarget.scrollTop)
          }
        }}
        className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] py-2 outline-none focus-visible:ring-1 focus-visible:ring-ring/30"
      >
        {useVirtual ? (
          <div
            className="relative min-w-full w-max"
            style={{ height: lines.length * LINE_HEIGHT_PX }}
          >
            <div
              className="will-change-transform"
              style={{ transform: `translate3d(0, ${startIndex * LINE_HEIGHT_PX}px, 0)` }}
            >
              {Array.from({ length: endIndex - startIndex }, (_, offset) => renderLineRow(startIndex + offset))}
            </div>
          </div>
        ) : wrap && lines.length > WRAP_CHUNK_SIZE * 2 ? (
          <div className="min-w-0">
            {Array.from({ length: Math.ceil(lines.length / WRAP_CHUNK_SIZE) }, (_, chunkIdx) => {
              const from = chunkIdx * WRAP_CHUNK_SIZE
              const to = Math.min(lines.length, from + WRAP_CHUNK_SIZE)
              // Only defer off-screen chunks below the initial fold (Modern Web Guidance)
              const defer = chunkIdx >= 2
              return (
                <div
                  key={chunkIdx}
                  style={
                    defer
                      ? ({
                          contentVisibility: "auto",
                          containIntrinsicSize: `auto ${(to - from) * LINE_HEIGHT_PX}px`,
                        } as React.CSSProperties)
                      : undefined
                  }
                >
                  {Array.from({ length: to - from }, (_, offset) => renderLineRow(from + offset))}
                </div>
              )
            })}
          </div>
        ) : (
          <div className={cn(wrap ? "min-w-0" : "min-w-full w-max")}>
            {lines.map((_, i) => renderLineRow(i))}
          </div>
        )}
      </div>

      {!eof && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-card/50 px-3 py-2 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {loadedBytes !== undefined && totalBytes !== undefined
              ? t("preview.loadedPartial", { loaded: formatSize(loadedBytes), total: formatSize(totalBytes) })
              : t("panel.truncated", { size: formatSize(loadedBytes ?? text.length) })}
          </span>
          {onLoadMore && (
            <Button type="button" variant="outline" size="xs" disabled={loadingMore} onClick={onLoadMore}>
              {loadingMore && <LoaderCircleIcon className="size-3 animate-spin" />}
              {loadingMore ? t("preview.loadingMore") : t("preview.loadMore")}
            </Button>
          )}
        </div>
      )}
    </div>
  )
})
