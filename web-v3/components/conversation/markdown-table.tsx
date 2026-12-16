"use client"

// Responsive, touch-friendly Markdown table renderer for desktop, web, and mobile WebView embeds.
// Replaces Streamdown's default double-bordered table wrapper to:
//   1. Remove redundant `overflow-y-auto` on inline tables (which triggers vertical scroll-chain lock
//      under `.aa-mobile-embed-sheet` on Android System WebView >= M144).
//   2. Present a single-surface hairline card with smooth horizontal edge-fade scroll affordances.
//   3. Route copy actions through `ThreadEnv.copy` (native clipboard + haptics on iOS/Android).
//   4. Provide a safe-area fullscreen table viewer with sticky header & optional frozen first column.
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type * as React from "react"
import type { ExtraProps } from "streamdown"
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  Maximize2Icon,
  MoveHorizontalIcon,
  PinIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

import { useThreadEnv } from "./env"

export interface MarkdownTableControls {
  showCopy: boolean
  showDownload: boolean
  showFullscreen: boolean
  streaming: boolean
}

const DEFAULT_TABLE_CONTROLS: MarkdownTableControls = {
  showCopy: true,
  showDownload: true,
  showFullscreen: true,
  streaming: false,
}

export const MarkdownTableControlsContext = createContext<MarkdownTableControls>(
  DEFAULT_TABLE_CONTROLS
)

export interface ExtractedTableData {
  headers: string[]
  rows: string[][]
}

function normalizeCellText(raw: string): string {
  return raw.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim()
}

/** Extracts header & body text matrices from a rendered HTML table element. */
export function extractTableData(table: HTMLTableElement): ExtractedTableData {
  const headers: string[] = []
  const rows: string[][] = []

  const headerRows = Array.from(table.querySelectorAll("thead tr"))
  if (headerRows.length > 0) {
    const firstHeader = headerRows[0]
    for (const cell of Array.from(firstHeader.querySelectorAll("th, td"))) {
      headers.push(normalizeCellText(cell.textContent ?? ""))
    }
  }

  const bodyRows = Array.from(table.querySelectorAll("tbody tr"))
  const sourceRows =
    bodyRows.length > 0
      ? bodyRows
      : Array.from(table.querySelectorAll("tr")).slice(headerRows.length)

  for (const row of sourceRows) {
    const cells = Array.from(row.querySelectorAll("td, th")).map((cell) =>
      normalizeCellText(cell.textContent ?? "")
    )
    if (cells.length > 0) rows.push(cells)
  }

  if (headers.length === 0 && rows.length > 0) {
    const first = rows.shift()
    if (first) headers.push(...first)
  }

  return { headers, rows }
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
}

/** Formats extracted table data into a clean GitHub-Flavored Markdown table. */
export function formatTableAsMarkdown(data: ExtractedTableData): string {
  const colCount = Math.max(
    data.headers.length,
    ...data.rows.map((r) => r.length),
    0
  )
  if (colCount === 0) return ""
  const pad = (cells: string[]) =>
    Array.from({ length: colCount }, (_, idx) => escapeMarkdownCell(cells[idx] ?? ""))
  const headerLine = `| ${pad(data.headers).join(" | ")} |`
  const sepLine = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`
  const rowLines = data.rows.map((row) => `| ${pad(row).join(" | ")} |`)
  return [headerLine, sepLine, ...rowLines].join("\n")
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

/** Formats extracted table data into RFC 4180 CSV. */
export function formatTableAsCsv(data: ExtractedTableData): string {
  const colCount = Math.max(
    data.headers.length,
    ...data.rows.map((r) => r.length),
    0
  )
  if (colCount === 0) return ""
  const line = (cells: string[]) =>
    Array.from({ length: colCount }, (_, idx) => escapeCsvCell(cells[idx] ?? "")).join(",")
  const lines = []
  if (data.headers.length > 0) lines.push(line(data.headers))
  for (const row of data.rows) lines.push(line(row))
  return lines.join("\n")
}

/** Formats extracted table data into tab-separated values (TSV). */
export function formatTableAsTsv(data: ExtractedTableData): string {
  const colCount = Math.max(
    data.headers.length,
    ...data.rows.map((r) => r.length),
    0
  )
  if (colCount === 0) return ""
  const clean = (v: string) => v.replace(/[\t\r\n]+/g, " ")
  const line = (cells: string[]) =>
    Array.from({ length: colCount }, (_, idx) => clean(cells[idx] ?? "")).join("\t")
  const lines = []
  if (data.headers.length > 0) lines.push(line(data.headers))
  for (const row of data.rows) lines.push(line(row))
  return lines.join("\n")
}

function triggerFileDownload(filename: string, content: string, mime: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return
  const blob = new Blob([content], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

interface TableMetrics {
  rows: number
  cols: number
  isOverflowing: boolean
  canScrollLeft: boolean
  canScrollRight: boolean
}

const INITIAL_METRICS: TableMetrics = {
  rows: 0,
  cols: 0,
  isOverflowing: false,
  canScrollLeft: false,
  canScrollRight: false,
}

type CopyFormat = "md" | "csv" | "tsv"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

function MarkdownTableImpl({
  children,
  className,
  node: _node,
  ...rest
}: React.ComponentProps<"table"> & ExtraProps) {
  void _node
  const env = useThreadEnv()
  const { t } = useI18n()
  const { showCopy, showDownload, showFullscreen, streaming } = useContext(
    MarkdownTableControlsContext
  )

  const scrollRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const fsScrollRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<number>(0)

  const [metrics, setMetrics] = useState<TableMetrics>(INITIAL_METRICS)
  const [copiedFormat, setCopiedFormat] = useState<CopyFormat | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [freezeFirstCol, setFreezeFirstCol] = useState(true)
  const [fsScrolledX, setFsScrolledX] = useState(false)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  const measure = useCallback(() => {
    const scrollEl = scrollRef.current
    const tableEl = tableRef.current
    if (!scrollEl || !tableEl) return

    const bodyRows = tableEl.querySelectorAll("tbody tr")
    const headCells = tableEl.querySelectorAll("thead tr:first-child th, thead tr:first-child td")
    const firstRowCells =
      headCells.length > 0
        ? headCells
        : tableEl.querySelectorAll("tr:first-child th, tr:first-child td")

    const rows =
      bodyRows.length > 0
        ? bodyRows.length
        : Math.max(0, tableEl.querySelectorAll("tr").length - (headCells.length > 0 ? 1 : 0))
    const cols = firstRowCells.length

    const overflow = scrollEl.scrollWidth - scrollEl.clientWidth
    const isOverflowing = overflow > 2
    const canScrollLeft = isOverflowing && scrollEl.scrollLeft > 2
    const canScrollRight = isOverflowing && scrollEl.scrollLeft < overflow - 2

    setMetrics((prev) => {
      if (
        prev.rows === rows &&
        prev.cols === cols &&
        prev.isOverflowing === isOverflowing &&
        prev.canScrollLeft === canScrollLeft &&
        prev.canScrollRight === canScrollRight
      ) {
        return prev
      }
      return { rows, cols, isOverflowing, canScrollLeft, canScrollRight }
    })
  }, [])

  useIsomorphicLayoutEffect(() => {
    measure()
  }, [children, measure])

  useEffect(() => {
    const scrollEl = scrollRef.current
    const tableEl = tableRef.current
    if (!scrollEl || !tableEl || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => measure())
    ro.observe(scrollEl)
    ro.observe(tableEl)
    return () => ro.disconnect()
  }, [measure])

  const copyTable = useCallback(
    (format: CopyFormat) => {
      const tableEl = tableRef.current
      if (!tableEl) return
      const data = extractTableData(tableEl)
      const text =
        format === "csv"
          ? formatTableAsCsv(data)
          : format === "tsv"
            ? formatTableAsTsv(data)
            : formatTableAsMarkdown(data)
      if (!text) return
      env.copy(text)
      setCopiedFormat(format)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedFormat(null), 1800)
    },
    [env]
  )

  const downloadTable = useCallback((format: "csv" | "md") => {
    const tableEl = tableRef.current
    if (!tableEl) return
    const data = extractTableData(tableEl)
    const content = format === "csv" ? formatTableAsCsv(data) : formatTableAsMarkdown(data)
    if (!content) return
    triggerFileDownload(
      `table.${format}`,
      content,
      format === "csv" ? "text/csv" : "text/markdown"
    )
  }, [])

  const onFullscreenScroll = useCallback(() => {
    const el = fsScrollRef.current
    if (!el) return
    const scrolled = el.scrollLeft > 2
    setFsScrolledX((prev) => (prev === scrolled ? prev : scrolled))
  }, [])

  const hasHeaderBar = showCopy || showDownload || showFullscreen
  const hasDimensions = metrics.rows > 0 && metrics.cols > 0
  const canFreezeFirstCol = metrics.cols >= 3
  const showDirectCopy = showCopy && !showDownload

  return (
    <div
      data-slot="markdown-table"
      data-streamdown="table-wrapper"
      data-overflowing={metrics.isOverflowing ? "true" : undefined}
      className="my-3.5 min-w-0 overflow-hidden rounded-xl border border-border bg-background"
    >
      {hasHeaderBar && (
        <div
          data-slot="markdown-table-toolbar"
          className="flex h-8 min-w-0 items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-2.5 dark:bg-card/80"
        >
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
            {hasDimensions && (
              <span className="truncate">
                {t("md.tableDimensions", { rows: metrics.rows, cols: metrics.cols })}
              </span>
            )}
            {metrics.isOverflowing && (
              <span
                data-slot="markdown-table-swipe-hint"
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 transition-opacity duration-150 motion-reduce:transition-none",
                  metrics.canScrollLeft ? "opacity-50" : "opacity-85"
                )}
              >
                {hasDimensions && <span aria-hidden="true">·</span>}
                <MoveHorizontalIcon className="size-3" aria-hidden="true" />
                <span>{t("md.tableSwipeHint")}</span>
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {showDirectCopy && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={streaming}
                aria-label={copiedFormat ? t("md.copied") : t("md.copyTable")}
                title={copiedFormat ? t("md.copied") : t("md.copyTable")}
                className="size-7 text-muted-foreground hover:text-foreground"
                onClick={() => copyTable("md")}
              >
                {copiedFormat ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              </Button>
            )}

            {showCopy && showDownload && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={streaming}
                      aria-label={copiedFormat ? t("md.copied") : t("md.copyTable")}
                      title={copiedFormat ? t("md.copied") : t("md.copyTable")}
                      className="size-7 text-muted-foreground hover:text-foreground"
                    />
                  }
                >
                  {copiedFormat ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-36">
                  <DropdownMenuItem onClick={() => copyTable("md")}>
                    {t("md.copyTableAsMarkdown")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => copyTable("csv")}>
                    {t("md.copyTableAsCsv")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => copyTable("tsv")}>
                    {t("md.copyTableAsTsv")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {showDownload && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={streaming}
                      aria-label={t("md.downloadTable")}
                      title={t("md.downloadTable")}
                      className="size-7 text-muted-foreground hover:text-foreground"
                    />
                  }
                >
                  <DownloadIcon className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-36">
                  <DropdownMenuItem onClick={() => downloadTable("csv")}>
                    {t("md.downloadTableAsCsv")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => downloadTable("md")}>
                    {t("md.downloadTableAsMarkdown")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {showFullscreen && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("md.expandTable")}
                title={t("md.expandTable")}
                className="size-7 text-muted-foreground hover:text-foreground"
                onClick={() => {
                  env.haptic?.("light")
                  setFsScrolledX(false)
                  setExpanded(true)
                }}
              >
                <Maximize2Icon className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
      )}

      <div data-slot="markdown-table-viewport" className="relative min-w-0">
        <div
          ref={scrollRef}
          data-slot="markdown-table-scroll"
          data-aa-hscroll="true"
          data-scroll-left={metrics.canScrollLeft ? "true" : undefined}
          data-scroll-right={metrics.canScrollRight ? "true" : undefined}
          role={metrics.isOverflowing ? "region" : undefined}
          tabIndex={metrics.isOverflowing ? 0 : undefined}
          aria-label={metrics.isOverflowing ? t("md.tableTitle") : undefined}
          onScroll={measure}
          className="min-w-0 overflow-x-auto outline-none focus-visible:ring-1 focus-visible:ring-ring/40"
        >
          <table
            ref={tableRef}
            data-streamdown="table"
            className={cn("w-max min-w-full border-collapse text-start", className)}
            {...rest}
          >
            {children}
          </table>
        </div>

        <div
          aria-hidden="true"
          data-slot="markdown-table-fade-left"
          className={cn(
            "pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r from-background via-background/75 to-transparent transition-opacity duration-150 motion-reduce:transition-none",
            metrics.canScrollLeft ? "opacity-100" : "opacity-0"
          )}
        />
        <div
          aria-hidden="true"
          data-slot="markdown-table-fade-right"
          className={cn(
            "pointer-events-none absolute inset-y-0 right-0 z-10 w-7 bg-gradient-to-l from-background via-background/80 to-transparent transition-opacity duration-150 motion-reduce:transition-none",
            metrics.canScrollRight ? "opacity-100" : "opacity-0"
          )}
        />
      </div>

      <span aria-live="polite" className="sr-only">
        {copiedFormat ? t("md.copied") : ""}
      </span>

      {expanded && (
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogContent
            showCloseButton={false}
            data-phone-fullscreen="true"
            data-slot="markdown-table-fullscreen"
            className="fixed inset-0 top-0 left-0 flex h-[var(--aa-vvh,100dvh)] w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none bg-background p-0 ring-0 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-[min(86dvh,820px)] sm:w-[min(94vw,1160px)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-card sm:ring-1 sm:ring-border"
          >
            <header
              data-slot="markdown-table-fullscreen-header"
              className="flex shrink-0 flex-col gap-2 border-b border-border bg-background/95 pb-2.5 pt-[max(0.625rem,var(--aa-safe-top,env(safe-area-inset-top)))] pl-[max(0.75rem,var(--aa-inset-left,env(safe-area-inset-left)))] pr-[max(0.75rem,var(--aa-inset-right,env(safe-area-inset-right)))] sm:flex-row sm:items-center sm:justify-between sm:px-5 sm:py-3"
            >
              <div className="flex min-w-0 items-center justify-between gap-2 sm:justify-start">
                <div className="flex min-w-0 items-baseline gap-2">
                  <DialogTitle className="truncate text-sm font-semibold">
                    {t("md.tableTitle")}
                  </DialogTitle>
                  <DialogDescription className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {hasDimensions
                      ? t("md.tableDimensions", { rows: metrics.rows, cols: metrics.cols })
                      : t("md.viewFullscreen")}
                  </DialogDescription>
                </div>

                <DialogClose
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("md.exitFullscreen")}
                      title={t("md.exitFullscreen")}
                      className="shrink-0 sm:hidden"
                    />
                  }
                >
                  <XIcon className="size-4" />
                </DialogClose>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:gap-1">
                {canFreezeFirstCol && (
                  <Button
                    type="button"
                    variant={freezeFirstCol ? "secondary" : "ghost"}
                    size="xs"
                    aria-pressed={freezeFirstCol}
                    aria-label={
                      freezeFirstCol ? t("md.unfreezeFirstColumn") : t("md.freezeFirstColumn")
                    }
                    title={
                      freezeFirstCol ? t("md.unfreezeFirstColumn") : t("md.freezeFirstColumn")
                    }
                    className="h-8 gap-1.5 px-2.5 text-xs sm:h-7 sm:px-2"
                    onClick={() => {
                      env.haptic?.("light")
                      setFreezeFirstCol((prev) => !prev)
                    }}
                  >
                    <PinIcon className="size-3" />
                    <span>{t("md.freezeFirstColumn")}</span>
                  </Button>
                )}

                {showCopy && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={streaming}
                      className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground sm:h-7 sm:px-2"
                      onClick={() => copyTable("md")}
                    >
                      {copiedFormat === "md" ? (
                        <CheckIcon className="size-3" />
                      ) : (
                        <CopyIcon className="size-3" />
                      )}
                      <span>{t("md.copyMarkdown")}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={streaming}
                      className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground sm:h-7 sm:px-2"
                      onClick={() => copyTable("csv")}
                    >
                      {copiedFormat === "csv" ? (
                        <CheckIcon className="size-3" />
                      ) : (
                        <CopyIcon className="size-3" />
                      )}
                      <span>{t("md.copyCsv")}</span>
                    </Button>
                  </>
                )}

                <DialogClose
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("md.exitFullscreen")}
                      title={t("md.exitFullscreen")}
                      className="hidden sm:inline-flex"
                    />
                  }
                >
                  <XIcon className="size-4" />
                </DialogClose>
              </div>
            </header>

            <div
              ref={fsScrollRef}
              data-slot="markdown-table-fullscreen-scroll"
              data-aa-hscroll="true"
              data-scrolled-x={fsScrolledX ? "true" : undefined}
              onScroll={onFullscreenScroll}
              className="aa-md min-h-0 flex-1 overflow-auto overscroll-contain pb-[max(1.5rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))] sm:pb-4"
            >
              <table
                data-streamdown="table"
                data-fullscreen-table="true"
                data-freeze-first-col={canFreezeFirstCol && freezeFirstCol ? "true" : undefined}
                className={cn("w-max min-w-full border-separate border-spacing-0 text-start", className)}
                {...rest}
              >
                {children}
              </table>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

export const MarkdownTable = memo(MarkdownTableImpl)
