"use client"

// Export conversation context modal:
//   - Main view stays minimal and focused: single-thumb pill slider for recent turns (matching
//     EffortSlider), compact live metrics, a single "Advanced Filters ›" row opening a nested
//     dialog for granular switches/tool verbosity, and collapsible Markdown preview.
//   - Default export includes conversation text, modified file path list (no diffs), and per-turn
//     tool usage counts (no tool inputs/outputs).
import { useMemo, useState } from "react"
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  HistoryIcon,
  LoaderCircleIcon,
  SlidersHorizontalIcon,
} from "lucide-react"
import { toast } from "sonner"

import { TurnRangeSlider } from "@/components/conversation/turn-range-slider"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
import type { Message } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  buildExportContext,
  DEFAULT_EXPORT_CONTEXT_OPTIONS,
  type ExportContextMetadata,
  type ExportContextOptions,
  type ExportToolCategory,
  type ExportToolDetail,
} from "@/lib/workbench/export-context"

const TOOL_CHAR_LIMITS: readonly number[] = [500, 1500, 4000, 0]
const LARGE_TOKEN_THRESHOLD = 40_000

function formatCompactCount(n: number): string {
  return n.toLocaleString("en-US")
}

function areFiltersDefault(options: ExportContextOptions): boolean {
  const def = DEFAULT_EXPORT_CONTEXT_OPTIONS
  if (
    options.includeMetadata !== def.includeMetadata ||
    options.includeUserAttachments !== def.includeUserAttachments ||
    options.includeThinking !== def.includeThinking ||
    options.includeTools !== def.includeTools ||
    options.toolDetail !== def.toolDetail ||
    options.maxToolChars !== def.maxToolChars ||
    options.includePlans !== def.includePlans ||
    options.includeCompactions !== def.includeCompactions
  ) {
    return false
  }
  for (const key of Object.keys(def.toolCategories) as ExportToolCategory[]) {
    if (options.toolCategories[key] !== def.toolCategories[key]) return false
  }
  return true
}

export function ExportContextDialog({
  open,
  onOpenChange,
  messages,
  hasMore,
  loadingOlder,
  onLoadAllOlder,
  meta,
  onHandoff,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  messages: readonly Message[]
  hasMore: boolean
  loadingOlder: boolean
  onLoadAllOlder?: () => Promise<void>
  meta: ExportContextMetadata
  onHandoff: (payload: { file: File; markdown: string; fileName: string; estimatedTokens: number }) => void
}) {
  const { t, locale } = useI18n()
  const [options, setOptions] = useState<ExportContextOptions>(DEFAULT_EXPORT_CONTEXT_OPTIONS)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [copiedJustNow, setCopiedJustNow] = useState(false)
  const [loadingAll, setLoadingAll] = useState(false)

  const exportedAt = useMemo(
    () => (open ? new Date().toISOString() : undefined),
    [open]
  )

  const result = useMemo(
    () =>
      open
        ? buildExportContext(messages, { ...meta, exportedAt }, options)
        : null,
    [exportedAt, messages, meta, open, options]
  )

  const toolCategoryDefs: { id: ExportToolCategory; label: string }[] = useMemo(
    () => [
      { id: "read_search", label: t("exportContext.toolCatReadSearch") },
      { id: "edit", label: t("exportContext.toolCatEdit") },
      { id: "execute", label: t("exportContext.toolCatExecute") },
      { id: "web_other", label: t("exportContext.toolCatWebOther") },
      { id: "subagent", label: t("exportContext.toolCatSubagent") },
    ],
    [t]
  )

  const emptyExport = !result || result.charCount === 0
  const largeTokens = Boolean(result && result.estimatedTokens >= LARGE_TOKEN_THRESHOLD)
  const isAllTurns = !result || result.totalTurns === 0 || result.includedTurns >= result.totalTurns
  const filtersDefault = areFiltersDefault(options)

  const formatRecentLabel = (count: number) =>
    count === 1 ? t("exportContext.scopeRecentOne") : t("exportContext.scopeRecent", { count })

  const rangeHeadline = useMemo(() => {
    if (!result || result.totalTurns === 0) return t("exportContext.rangeAll", { total: 0 })
    if (isAllTurns) return t("exportContext.rangeAll", { total: result.totalTurns })
    return result.includedTurns === 1
      ? t("exportContext.scopeRecentOne")
      : t("exportContext.scopeRecent", { count: result.includedTurns })
  }, [isAllTurns, result, t])

  const filterSummary = useMemo(() => {
    if (filtersDefault) return t("exportContext.summaryDefault")
    const parts: string[] = []
    if (options.includeTools) {
      if (options.toolDetail === "compact") {
        if (options.toolCategories.edit) parts.push(t("exportContext.summaryModifiedFiles"))
        parts.push(t("exportContext.summaryToolCounts"))
      } else if (options.toolDetail === "summary") {
        parts.push(t("exportContext.summaryToolsTitles"))
      } else {
        parts.push(t("exportContext.summaryToolsFull"))
      }
    }
    if (options.includeThinking) parts.push(t("exportContext.summaryThinking"))
    if (options.includePlans || options.includeCompactions) parts.push(t("exportContext.summaryPlans"))
    if (parts.length === 0) return t("exportContext.summaryConversationOnly")
    const sep = locale === "zh-CN" ? "、" : ", "
    return parts.join(sep)
  }, [filtersDefault, locale, options, t])

  const toggleToolCategory = (cat: ExportToolCategory) => {
    setOptions((prev) => ({
      ...prev,
      toolCategories: {
        ...prev.toolCategories,
        [cat]: !prev.toolCategories[cat],
      },
    }))
  }

  const resetFilters = () => {
    setOptions((prev) => ({
      ...DEFAULT_EXPORT_CONTEXT_OPTIONS,
      turnRange: prev.turnRange,
      maxTurns: prev.maxTurns,
    }))
  }

  const handleRecentTurnsChange = (count: number) => {
    if (!result || result.totalTurns <= 0) return
    setOptions((prev) => ({
      ...prev,
      turnRange: null,
      maxTurns: count >= result.totalTurns ? null : count,
    }))
  }

  const handleLoadAll = async () => {
    if (!onLoadAllOlder || loadingAll) return
    setLoadingAll(true)
    try {
      await onLoadAllOlder()
      // Include newly loaded earlier turns in the range immediately.
      setOptions((prev) => ({ ...prev, maxTurns: null, turnRange: null }))
    } finally {
      setLoadingAll(false)
    }
  }

  const handleCopy = () => {
    if (!result || emptyExport) return
    void navigator.clipboard
      ?.writeText(result.markdown)
      .then(() => {
        setCopiedJustNow(true)
        toast.success(
          t("exportContext.copied", { tokens: formatCompactCount(result.estimatedTokens) })
        )
        window.setTimeout(() => setCopiedJustNow(false), 1800)
      })
      .catch(() => toast.error(t("common.copyFailed")))
  }

  const handleDownload = () => {
    if (!result || emptyExport) return
    const blob = new Blob([result.markdown], { type: "text/markdown;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = result.fileName
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  const handleHandoff = () => {
    if (!result || emptyExport) return
    const file = new File([result.markdown], result.fileName, {
      type: "text/markdown;charset=utf-8",
    })
    setAdvancedOpen(false)
    onOpenChange(false)
    onHandoff({
      file,
      markdown: result.markdown,
      fileName: result.fileName,
      estimatedTokens: result.estimatedTokens,
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setAdvancedOpen(false)
        onOpenChange(nextOpen)
      }}
    >
      <DialogContent className="flex max-h-[min(86dvh,42rem)] flex-col gap-5 overflow-hidden sm:max-w-xl">
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>{t("exportContext.title")}</DialogTitle>
          <DialogDescription>{t("exportContext.description")}</DialogDescription>
        </DialogHeader>

        {result && (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain">
            {/* Recent turns slider card (EffortSlider pill-in-pill language) */}
            <section
              data-slot="export-range-card"
              className="space-y-3.5 rounded-2xl bg-card p-4 dark:bg-secondary/45"
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium text-foreground">
                  {t("exportContext.turnScope")}
                </span>
                <div className="flex items-center gap-2">
                  {!isAllTurns && (
                    <button
                      type="button"
                      onClick={() => setOptions((prev) => ({ ...prev, maxTurns: null, turnRange: null }))}
                      className="cursor-pointer text-xs text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {t("exportContext.rangeReset")}
                    </button>
                  )}
                  <span
                    data-slot="export-range-readout"
                    className="text-sm font-medium text-foreground tabular-nums"
                  >
                    {rangeHeadline}
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <TurnRangeSlider
                  totalTurns={result.totalTurns}
                  value={result.includedTurns}
                  onChange={handleRecentTurnsChange}
                  ariaLabel={t("exportContext.turnScope")}
                  formatValue={(count) =>
                    count >= result.totalTurns
                      ? t("exportContext.rangeAll", { total: result.totalTurns })
                      : formatRecentLabel(count)
                  }
                />
                {result.totalTurns > 1 && (
                  <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
                    <span>{t("exportContext.scopeRecentOne")}</span>
                    <span>{t("exportContext.rangeAll", { total: result.totalTurns })}</span>
                  </div>
                )}
              </div>

              {hasMore && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <HistoryIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{t("exportContext.hasMoreHint", { loaded: result.totalTurns })}</span>
                  </span>
                  {onLoadAllOlder && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={loadingAll || loadingOlder}
                      onClick={() => void handleLoadAll()}
                    >
                      {(loadingAll || loadingOlder) && <LoaderCircleIcon className="size-3 animate-spin" />}
                      {loadingAll || loadingOlder
                        ? t("exportContext.loadingHistory")
                        : t("exportContext.loadAllHistory")}
                    </Button>
                  )}
                </div>
              )}
            </section>

            {/* Compact live estimate + Advanced Filters entry */}
            <div className="divide-y divide-border/60 overflow-hidden rounded-2xl bg-card dark:bg-secondary/45">
              <div
                data-slot="export-stats-row"
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs tabular-nums"
              >
                <span className={cn(largeTokens ? "font-medium text-warning" : "text-muted-foreground")}>
                  {t("exportContext.statsSummary", {
                    turns: result.includedTurns,
                    chars: formatCompactCount(result.charCount),
                    tokens: formatCompactCount(result.estimatedTokens),
                  })}
                </span>
                {result.modifiedFiles.length > 0 && options.includeTools && options.toolCategories.edit && (
                  <span className="text-muted-foreground">
                    {t("exportContext.statsModifiedFiles", { count: result.modifiedFiles.length })}
                  </span>
                )}
              </div>

              <button
                type="button"
                data-slot="export-advanced-trigger"
                onClick={() => setAdvancedOpen(true)}
                className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-hover/50 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {t("exportContext.contentSection")}
                    </span>
                    {!filtersDefault && (
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                        {t("exportContext.advancedCustomized")}
                      </span>
                    )}
                  </div>
                  <p className="truncate text-xs text-muted-foreground">{filterSummary}</p>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                  <SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
                  <span>{t("exportContext.advancedTitle")}</span>
                  <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                </span>
              </button>
            </div>

            {largeTokens && (
              <div className="flex items-start gap-2 rounded-2xl bg-warning/10 px-4 py-3 text-xs text-warning">
                <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span className="leading-relaxed">{t("exportContext.largeWarning")}</span>
              </div>
            )}

            {/* Collapsible Markdown preview */}
            <details className="aa-disclosure group/preview rounded-2xl bg-card px-4 py-3 dark:bg-secondary/45">
              <summary className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground select-none transition-colors hover:text-foreground">
                <ChevronRightIcon className="size-4 shrink-0 transition-transform duration-150 group-open/preview:rotate-90" />
                <span className="min-w-0 truncate">
                  {t("exportContext.previewLabel", { name: result.fileName })}
                </span>
              </summary>
              <pre className="mt-3 max-h-56 overflow-auto rounded-xl bg-background/80 p-3.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
                {result.markdown}
              </pre>
            </details>
          </div>
        )}

        <DialogFooter className="shrink-0 flex-wrap items-center justify-between gap-2 pt-1 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={emptyExport}
            onClick={handleDownload}
          >
            <DownloadIcon className="size-4" />
            {t("exportContext.downloadMd")}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={emptyExport}
              onClick={handleCopy}
            >
              {copiedJustNow ? <CheckIcon className="size-4 text-success" /> : <CopyIcon className="size-4" />}
              {t("exportContext.copy")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={emptyExport}
              onClick={handleHandoff}
            >
              {t("exportContext.handoff")}
              <ArrowRightIcon className="size-4" />
            </Button>
          </div>
        </DialogFooter>

        {/* Nested sub-dialog: Advanced Filters */}
        <Dialog open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <DialogContent
            data-slot="export-advanced-dialog"
            className="flex max-h-[min(90dvh,48rem)] flex-col gap-4 overflow-hidden sm:max-w-xl"
          >
            <DialogHeader className="shrink-0 pr-8">
              <DialogTitle>{t("exportContext.advancedTitle")}</DialogTitle>
              <DialogDescription>{t("exportContext.advancedDesc")}</DialogDescription>
            </DialogHeader>

            {result && (
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain">
                <div className="divide-y divide-border/60 rounded-2xl bg-card dark:bg-secondary/45">
                  <ToggleRow
                    label={t("exportContext.includeMetadata")}
                    hint={t("exportContext.includeMetadataHint")}
                    checked={options.includeMetadata}
                    onCheckedChange={(v) => setOptions((prev) => ({ ...prev, includeMetadata: v }))}
                  />
                  <ToggleRow
                    label={t("exportContext.includeAttachments")}
                    checked={options.includeUserAttachments}
                    onCheckedChange={(v) => setOptions((prev) => ({ ...prev, includeUserAttachments: v }))}
                  />
                  <ToggleRow
                    label={t("exportContext.includeThinking")}
                    hint={
                      result.availableThinkingCount > 0
                        ? `${t("exportContext.includeThinkingHint")} · ${result.availableThinkingCount}`
                        : t("exportContext.includeThinkingHint")
                    }
                    checked={options.includeThinking}
                    onCheckedChange={(v) => setOptions((prev) => ({ ...prev, includeThinking: v }))}
                  />
                  <ToggleRow
                    label={t("exportContext.includePlans")}
                    checked={options.includePlans && options.includeCompactions}
                    onCheckedChange={(v) =>
                      setOptions((prev) => ({ ...prev, includePlans: v, includeCompactions: v }))
                    }
                  />
                  <ToggleRow
                    label={t("exportContext.includeTools")}
                    hint={t("exportContext.includeToolsHint")}
                    checked={options.includeTools}
                    onCheckedChange={(v) => setOptions((prev) => ({ ...prev, includeTools: v }))}
                  />
                </div>

                {options.includeTools && (
                  <div className="space-y-3.5 rounded-2xl bg-card p-3.5 dark:bg-secondary/45">
                    <div className="space-y-2">
                      <p className="text-sm font-medium text-foreground">
                        {t("exportContext.toolDetail")}
                      </p>
                      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t("exportContext.toolDetail")}>
                        {(
                          [
                            ["compact", t("exportContext.toolDetailCompact")],
                            ["summary", t("exportContext.toolDetailSummary")],
                            ["full", t("exportContext.toolDetailFull")],
                          ] as [ExportToolDetail, string][]
                        ).map(([mode, label]) => {
                          const selected = options.toolDetail === mode
                          return (
                            <button
                              key={mode}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              onClick={() => setOptions((prev) => ({ ...prev, toolDetail: mode }))}
                              className={cn(
                                "h-7 cursor-pointer rounded-full px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
                                selected
                                  ? "bg-foreground text-background"
                                  : "bg-secondary text-muted-foreground hover:text-foreground dark:bg-popover"
                              )}
                            >
                              {label}
                            </button>
                          )
                        })}
                      </div>
                      {options.toolDetail === "compact" && (
                        <p className="text-xs text-muted-foreground">
                          {t("exportContext.toolDetailCompactHint")}
                        </p>
                      )}
                    </div>

                    {options.toolDetail === "full" && (
                      <div className="space-y-2 border-t border-border/60 pt-3">
                        <p className="text-sm font-medium text-foreground">
                          {t("exportContext.maxToolChars")}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {TOOL_CHAR_LIMITS.map((limit) => {
                            const selected = options.maxToolChars === limit
                            return (
                              <button
                                key={limit}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => setOptions((prev) => ({ ...prev, maxToolChars: limit }))}
                                className={cn(
                                  "h-7 cursor-pointer rounded-full px-3 text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
                                  selected
                                    ? "bg-foreground text-background"
                                    : "bg-secondary text-muted-foreground hover:text-foreground dark:bg-popover"
                                )}
                              >
                                {limit === 0
                                  ? t("exportContext.unlimited")
                                  : t("exportContext.charsUnit", { count: formatCompactCount(limit) })}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    <div className="space-y-2 border-t border-border/60 pt-3">
                      <p className="text-sm font-medium text-foreground">
                        {t("exportContext.toolCategories")}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {toolCategoryDefs.map(({ id, label }) => {
                          const active = options.toolCategories[id]
                          const count = result.availableToolCounts[id]
                          return (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={active}
                              onClick={() => toggleToolCategory(id)}
                              className={cn(
                                "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
                                active
                                  ? "bg-foreground text-background"
                                  : "bg-secondary text-muted-foreground hover:text-foreground dark:bg-popover",
                                count === 0 && !active && "opacity-60"
                              )}
                            >
                              <span>{label}</span>
                              <span
                                className={cn(
                                  "tabular-nums",
                                  active ? "text-background/70" : "text-muted-foreground"
                                )}
                              >
                                {count}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <DialogFooter className="shrink-0 flex-wrap items-center justify-between gap-2 pt-1 sm:justify-between">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={filtersDefault}
                onClick={resetFilters}
              >
                {t("exportContext.advancedReset")}
              </Button>
              <Button type="button" size="sm" onClick={() => setAdvancedOpen(false)}>
                {t("exportContext.advancedDone")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  )
}

function ToggleRow({
  label,
  hint,
  checked,
  onCheckedChange,
}: {
  label: string
  hint?: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-2.5">
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium text-foreground">{label}</p>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      <Switch checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  )
}
