"use client"

// Backend-driven conversation context export dialog:
//   - Calls `aa.v3.Device/export_session_context` so full conversation history is loaded and
//     filtered on the work device host without manual pagination or heavy client transfers.
//   - Main view stays calm and focused: single-thumb pill slider over smart adaptive stops
//     (defaulting to the ~50% midpoint stop returned by the host), compact live metrics, a single
//     "Advanced Filters ›" row opening a nested dialog, and collapsible Markdown preview.
//   - Older Connectors without `export_session_context` display a clear upgrade notice instead of
//     running a divergent local fallback.
import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ArrowRightIcon,
  ArrowUpCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  LoaderCircleIcon,
  SlidersHorizontalIcon,
  WifiOffIcon,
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
import type { ExportSessionContextResponse } from "@/lib/generated/device"
import type {
  ExportSessionContextCallResult,
  ExportSessionContextParams,
} from "@/lib/mesh/tunnel/device-api"
import { cn } from "@/lib/utils"
import {
  DEFAULT_EXPORT_CONTEXT_FILTERS,
  type ExportContextFilters,
  type ExportToolCategory,
  type ExportToolDetail,
} from "@/lib/workbench/export-context"

const TOOL_CHAR_LIMITS: readonly number[] = [500, 1500, 4000, 0]
const LARGE_TOKEN_THRESHOLD = 40_000
const SCRUB_DEBOUNCE_MS = 90

type ExportDialogStatus = "loading" | "ready" | "unsupported" | "offline" | "error"

interface ExportQuery {
  maxTurns: number | undefined
  filters: ExportContextFilters
  nonce: number
  debounceMs: number
}

function formatCompactCount(n: number): string {
  return n.toLocaleString("en-US")
}

function areFiltersDefault(filters: ExportContextFilters): boolean {
  const def = DEFAULT_EXPORT_CONTEXT_FILTERS
  if (
    filters.includeMetadata !== def.includeMetadata ||
    filters.includeUserAttachments !== def.includeUserAttachments ||
    filters.includeThinking !== def.includeThinking ||
    filters.includeTools !== def.includeTools ||
    filters.toolDetail !== def.toolDetail ||
    filters.maxToolChars !== def.maxToolChars ||
    filters.includePlans !== def.includePlans ||
    filters.includeCompactions !== def.includeCompactions
  ) {
    return false
  }
  for (const key of Object.keys(def.toolCategories) as ExportToolCategory[]) {
    if (filters.toolCategories[key] !== def.toolCategories[key]) return false
  }
  return true
}

function cloneDefaultFilters(): ExportContextFilters {
  return {
    ...DEFAULT_EXPORT_CONTEXT_FILTERS,
    toolCategories: { ...DEFAULT_EXPORT_CONTEXT_FILTERS.toolCategories },
  }
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && (err.name === "AbortError" || /aborted/i.test(err.message)))
  )
}

export function ExportContextDialog({
  open,
  onOpenChange,
  sessionId,
  offline = false,
  onExport,
  onHandoff,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  offline?: boolean
  onExport: (
    params: ExportSessionContextParams,
    signal?: AbortSignal
  ) => Promise<ExportSessionContextCallResult>
  onHandoff: (payload: { file: File; markdown: string; fileName: string; estimatedTokens: number }) => void
}) {
  const { t, locale } = useI18n()
  const [filters, setFilters] = useState<ExportContextFilters>(cloneDefaultFilters)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [copiedJustNow, setCopiedJustNow] = useState(false)
  const [status, setStatus] = useState<ExportDialogStatus>("loading")
  const [response, setResponse] = useState<ExportSessionContextResponse | null>(null)
  const [displayStopIndex, setDisplayStopIndex] = useState<number | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [query, setQuery] = useState<ExportQuery>({
    maxTurns: undefined,
    filters: cloneDefaultFilters(),
    nonce: 0,
    debounceMs: 0,
  })

  const onExportRef = useRef(onExport)
  onExportRef.current = onExport
  const responseRef = useRef(response)
  responseRef.current = response
  const displayStopIndexRef = useRef(displayStopIndex)
  displayStopIndexRef.current = displayStopIndex
  const prevOpenRef = useRef(false)
  const prevSessionIdRef = useRef(sessionId)

  // Reset per-open state so each open starts fresh at the host-selected ~50% midpoint stop.
  useEffect(() => {
    const opening = open && (!prevOpenRef.current || prevSessionIdRef.current !== sessionId)
    prevOpenRef.current = open
    prevSessionIdRef.current = sessionId
    if (!opening) return

    const initialFilters = cloneDefaultFilters()
    setFilters(initialFilters)
    setAdvancedOpen(false)
    setCopiedJustNow(false)
    setResponse(null)
    responseRef.current = null
    setDisplayStopIndex(null)
    displayStopIndexRef.current = null
    setErrorMessage(null)
    setRefreshing(false)
    setStatus(offline ? "offline" : "loading")
    setQuery((prev) => ({
      maxTurns: undefined,
      filters: initialFilters,
      nonce: prev.nonce + 1,
      debounceMs: 0,
    }))
  }, [offline, open, sessionId])

  // Execute backend export RPC on open, stop scrub, filter change, or retry.
  useEffect(() => {
    if (!open) return
    if (offline) {
      setStatus("offline")
      setRefreshing(false)
      return
    }

    const controller = new AbortController()
    let active = true

    const run = async () => {
      if (responseRef.current) {
        setRefreshing(true)
      } else {
        setStatus("loading")
      }
      setErrorMessage(null)

      const params: ExportSessionContextParams = {
        session_id: sessionId,
        ...(query.maxTurns !== undefined ? { max_turns: query.maxTurns } : {}),
        include_metadata: query.filters.includeMetadata,
        include_user_attachments: query.filters.includeUserAttachments,
        include_thinking: query.filters.includeThinking,
        include_plans: query.filters.includePlans,
        include_compactions: query.filters.includeCompactions,
        include_tools: query.filters.includeTools,
        tool_detail: query.filters.toolDetail,
        max_tool_chars: query.filters.maxToolChars,
        tool_categories: { ...query.filters.toolCategories },
      }

      try {
        const res = await onExportRef.current(params, controller.signal)
        if (!active || controller.signal.aborted) return
        if (!res.supported) {
          setResponse(null)
          responseRef.current = null
          setStatus("unsupported")
          setRefreshing(false)
          return
        }
        setResponse(res.data)
        responseRef.current = res.data
        if (displayStopIndexRef.current === null) {
          const initialIdx = res.data.selected_stop_index
          setDisplayStopIndex(initialIdx)
          displayStopIndexRef.current = initialIdx
        }
        setStatus("ready")
        setErrorMessage(null)
        setRefreshing(false)
      } catch (err) {
        if (!active || controller.signal.aborted || isAbortError(err)) return
        const msg = err instanceof Error && err.message.trim() ? err.message : t("exportContext.loadFailed")
        setErrorMessage(msg)
        setRefreshing(false)
        if (!responseRef.current) {
          setStatus("error")
        }
      }
    }

    if (query.debounceMs > 0) {
      const timer = window.setTimeout(() => {
        void run()
      }, query.debounceMs)
      return () => {
        active = false
        window.clearTimeout(timer)
        controller.abort()
      }
    }

    void run()
    return () => {
      active = false
      controller.abort()
    }
  }, [offline, open, query, sessionId, t])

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

  const stops = response?.turn_stops ?? []
  const lastStopIndex = Math.max(0, stops.length - 1)
  const activeStopIndex =
    stops.length === 0
      ? 0
      : Math.max(0, Math.min(lastStopIndex, displayStopIndex ?? response?.selected_stop_index ?? 0))
  const selectedStopTurns = stops[activeStopIndex] ?? response?.included_turns ?? 0
  const isAllTurns = !response || response.total_turns === 0 || activeStopIndex >= lastStopIndex
  const filtersDefault = areFiltersDefault(filters)
  const emptyConversation = status === "ready" && response !== null && response.total_turns === 0
  const actionsDisabled =
    status !== "ready" || !response || response.char_count === 0 || refreshing
  const largeTokens = Boolean(response && response.estimated_tokens >= LARGE_TOKEN_THRESHOLD)

  const formatStopLabel = (turns: number, isAll: boolean) => {
    if (!response || response.total_turns === 0) return t("exportContext.rangeAll", { total: 0 })
    if (isAll) return t("exportContext.rangeAll", { total: response.total_turns })
    return turns === 1 ? t("exportContext.scopeRecentOne") : t("exportContext.scopeRecent", { count: turns })
  }

  const rangeHeadline = formatStopLabel(selectedStopTurns, isAllTurns)

  const filterSummary = useMemo(() => {
    if (filtersDefault) return t("exportContext.summaryDefault")
    const parts: string[] = []
    if (filters.includeTools) {
      if (filters.toolDetail === "compact") {
        if (filters.toolCategories.edit) parts.push(t("exportContext.summaryModifiedFiles"))
        parts.push(t("exportContext.summaryToolCounts"))
      } else if (filters.toolDetail === "summary") {
        parts.push(t("exportContext.summaryToolsTitles"))
      } else {
        parts.push(t("exportContext.summaryToolsFull"))
      }
    }
    if (filters.includeThinking) parts.push(t("exportContext.summaryThinking"))
    if (filters.includePlans || filters.includeCompactions) parts.push(t("exportContext.summaryPlans"))
    if (parts.length === 0) return t("exportContext.summaryConversationOnly")
    const sep = locale === "zh-CN" ? "、" : ", "
    return parts.join(sep)
  }, [filters, filtersDefault, locale, t])

  const maxTurnsForStopIndex = (idx: number | null): number | undefined => {
    if (idx === null || stops.length === 0) return undefined
    const bounded = Math.max(0, Math.min(lastStopIndex, idx))
    return bounded >= lastStopIndex ? 0 : stops[bounded]
  }

  const updateFilters = (updater: (prev: ExportContextFilters) => ExportContextFilters) => {
    setFilters((prev) => {
      const next = updater(prev)
      setQuery((q) => ({
        maxTurns: maxTurnsForStopIndex(displayStopIndexRef.current),
        filters: next,
        nonce: q.nonce,
        debounceMs: 0,
      }))
      return next
    })
  }

  const handleSelectStopIndex = (nextIdx: number) => {
    if (stops.length === 0) return
    const bounded = Math.max(0, Math.min(lastStopIndex, nextIdx))
    setDisplayStopIndex(bounded)
    displayStopIndexRef.current = bounded
    setQuery((q) => ({
      maxTurns: bounded >= lastStopIndex ? 0 : stops[bounded],
      filters,
      nonce: q.nonce,
      debounceMs: SCRUB_DEBOUNCE_MS,
    }))
  }

  const handleSelectAllTurns = () => {
    if (stops.length === 0) return
    setDisplayStopIndex(lastStopIndex)
    displayStopIndexRef.current = lastStopIndex
    setQuery((q) => ({
      maxTurns: 0,
      filters,
      nonce: q.nonce,
      debounceMs: 0,
    }))
  }

  const handleRetry = () => {
    setQuery((q) => ({
      ...q,
      nonce: q.nonce + 1,
      debounceMs: 0,
    }))
  }

  const handleCopy = () => {
    if (!response || actionsDisabled) return
    void navigator.clipboard
      ?.writeText(response.markdown)
      .then(() => {
        setCopiedJustNow(true)
        toast.success(
          t("exportContext.copied", { tokens: formatCompactCount(response.estimated_tokens) })
        )
        window.setTimeout(() => setCopiedJustNow(false), 1800)
      })
      .catch(() => toast.error(t("common.copyFailed")))
  }

  const handleDownload = () => {
    if (!response || actionsDisabled) return
    const blob = new Blob([response.markdown], { type: "text/markdown;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = response.file_name
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  const handleHandoff = () => {
    if (!response || actionsDisabled) return
    const file = new File([response.markdown], response.file_name, {
      type: "text/markdown;charset=utf-8",
    })
    setAdvancedOpen(false)
    onOpenChange(false)
    onHandoff({
      file,
      markdown: response.markdown,
      fileName: response.file_name,
      estimatedTokens: response.estimated_tokens,
    })
  }

  const showActionFooter = status === "ready" && !emptyConversation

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

        {status === "loading" && (
          <div
            data-slot="export-loading-state"
            className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-card px-6 py-10 text-center dark:bg-secondary/45"
          >
            <LoaderCircleIcon className="size-5 animate-spin text-muted-foreground" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">{t("exportContext.loading")}</p>
          </div>
        )}

        {status === "unsupported" && (
          <div
            data-slot="export-unsupported-state"
            className="flex flex-col items-center justify-center gap-2.5 rounded-2xl bg-card px-6 py-8 text-center dark:bg-secondary/45"
          >
            <ArrowUpCircleIcon className="size-6 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">
              {t("exportContext.unsupportedTitle")}
            </p>
            <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
              {t("exportContext.unsupportedDesc")}
            </p>
          </div>
        )}

        {status === "offline" && (
          <div
            data-slot="export-offline-state"
            className="flex flex-col items-center justify-center gap-2.5 rounded-2xl bg-card px-6 py-8 text-center dark:bg-secondary/45"
          >
            <WifiOffIcon className="size-6 text-muted-foreground" aria-hidden="true" />
            <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
              {t("exportContext.offlineDesc")}
            </p>
          </div>
        )}

        {status === "error" && (
          <div
            data-slot="export-error-state"
            className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-card px-6 py-8 text-center dark:bg-secondary/45"
          >
            <AlertCircleIcon className="size-6 text-destructive" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{t("exportContext.loadFailed")}</p>
              {errorMessage && errorMessage !== t("exportContext.loadFailed") && (
                <p className="max-w-sm text-xs text-muted-foreground">{errorMessage}</p>
              )}
            </div>
            <Button type="button" variant="outline" size="sm" onClick={handleRetry}>
              {t("exportContext.retry")}
            </Button>
          </div>
        )}

        {emptyConversation && (
          <div
            data-slot="export-empty-state"
            className="rounded-2xl bg-card px-6 py-8 text-center text-sm text-muted-foreground dark:bg-secondary/45"
          >
            {t("exportContext.empty")}
          </div>
        )}

        {status === "ready" && response && response.total_turns > 0 && (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain">
            {/* Recent turns pill slider card (1:1 EffortSlider pill-in-pill language) */}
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
                      onClick={handleSelectAllTurns}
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
                  stops={stops}
                  selectedIndex={activeStopIndex}
                  onSelectIndex={handleSelectStopIndex}
                  ariaLabel={t("exportContext.turnScope")}
                  formatStop={formatStopLabel}
                />
                {stops.length > 1 && (
                  <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
                    <span>{t("exportContext.scopeRecentOne")}</span>
                    <span>{t("exportContext.rangeAll", { total: response.total_turns })}</span>
                  </div>
                )}
              </div>
            </section>

            {/* Compact live estimate + Advanced Filters entry */}
            <div className="divide-y divide-border/60 overflow-hidden rounded-2xl bg-card dark:bg-secondary/45">
              <div
                data-slot="export-stats-row"
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs tabular-nums"
              >
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5",
                    largeTokens ? "font-medium text-warning" : "text-muted-foreground"
                  )}
                >
                  {refreshing && (
                    <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                  )}
                  <span>
                    {t("exportContext.statsSummary", {
                      turns: response.included_turns,
                      chars: formatCompactCount(response.char_count),
                      tokens: formatCompactCount(response.estimated_tokens),
                    })}
                  </span>
                </span>
                {response.modified_files.length > 0 && filters.includeTools && filters.toolCategories.edit && (
                  <span className="text-muted-foreground">
                    {t("exportContext.statsModifiedFiles", { count: response.modified_files.length })}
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

            {errorMessage && (
              <div className="flex items-center justify-between gap-3 rounded-2xl bg-destructive/10 px-4 py-3 text-xs text-destructive">
                <span className="min-w-0 leading-relaxed">{errorMessage}</span>
                <Button type="button" variant="ghost" size="xs" onClick={handleRetry}>
                  {t("exportContext.retry")}
                </Button>
              </div>
            )}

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
                  {t("exportContext.previewLabel", { name: response.file_name })}
                </span>
              </summary>
              <pre className="mt-3 max-h-56 overflow-auto rounded-xl bg-background/80 p-3.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
                {response.markdown}
              </pre>
            </details>
          </div>
        )}

        {showActionFooter ? (
          <DialogFooter className="shrink-0 flex-wrap items-center justify-between gap-2 pt-1 sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={actionsDisabled}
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
                disabled={actionsDisabled}
                onClick={handleCopy}
              >
                {copiedJustNow ? <CheckIcon className="size-4 text-success" /> : <CopyIcon className="size-4" />}
                {t("exportContext.copy")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={actionsDisabled}
                onClick={handleHandoff}
              >
                {t("exportContext.handoff")}
                <ArrowRightIcon className="size-4" />
              </Button>
            </div>
          </DialogFooter>
        ) : (
          <DialogFooter className="shrink-0 pt-1">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </Button>
          </DialogFooter>
        )}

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

            {response && (
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain">
                <div className="divide-y divide-border/60 rounded-2xl bg-card dark:bg-secondary/45">
                  <ToggleRow
                    label={t("exportContext.includeMetadata")}
                    hint={t("exportContext.includeMetadataHint")}
                    checked={filters.includeMetadata}
                    onCheckedChange={(v) => updateFilters((prev) => ({ ...prev, includeMetadata: v }))}
                  />
                  <ToggleRow
                    label={t("exportContext.includeAttachments")}
                    checked={filters.includeUserAttachments}
                    onCheckedChange={(v) =>
                      updateFilters((prev) => ({ ...prev, includeUserAttachments: v }))
                    }
                  />
                  <ToggleRow
                    label={t("exportContext.includeThinking")}
                    hint={
                      response.available_thinking_count > 0
                        ? `${t("exportContext.includeThinkingHint")} · ${response.available_thinking_count}`
                        : t("exportContext.includeThinkingHint")
                    }
                    checked={filters.includeThinking}
                    onCheckedChange={(v) => updateFilters((prev) => ({ ...prev, includeThinking: v }))}
                  />
                  <ToggleRow
                    label={t("exportContext.includePlans")}
                    checked={filters.includePlans && filters.includeCompactions}
                    onCheckedChange={(v) =>
                      updateFilters((prev) => ({ ...prev, includePlans: v, includeCompactions: v }))
                    }
                  />
                  <ToggleRow
                    label={t("exportContext.includeTools")}
                    hint={t("exportContext.includeToolsHint")}
                    checked={filters.includeTools}
                    onCheckedChange={(v) => updateFilters((prev) => ({ ...prev, includeTools: v }))}
                  />
                </div>

                {filters.includeTools && (
                  <div className="space-y-3.5 rounded-2xl bg-card p-3.5 dark:bg-secondary/45">
                    <div className="space-y-2">
                      <p className="text-sm font-medium text-foreground">
                        {t("exportContext.toolDetail")}
                      </p>
                      <div
                        className="flex flex-wrap gap-1.5"
                        role="radiogroup"
                        aria-label={t("exportContext.toolDetail")}
                      >
                        {(
                          [
                            ["compact", t("exportContext.toolDetailCompact")],
                            ["summary", t("exportContext.toolDetailSummary")],
                            ["full", t("exportContext.toolDetailFull")],
                          ] as [ExportToolDetail, string][]
                        ).map(([mode, label]) => {
                          const selected = filters.toolDetail === mode
                          return (
                            <button
                              key={mode}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              onClick={() => updateFilters((prev) => ({ ...prev, toolDetail: mode }))}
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
                      {filters.toolDetail === "compact" && (
                        <p className="text-xs text-muted-foreground">
                          {t("exportContext.toolDetailCompactHint")}
                        </p>
                      )}
                    </div>

                    {filters.toolDetail === "full" && (
                      <div className="space-y-2 border-t border-border/60 pt-3">
                        <p className="text-sm font-medium text-foreground">
                          {t("exportContext.maxToolChars")}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {TOOL_CHAR_LIMITS.map((limit) => {
                            const selected = filters.maxToolChars === limit
                            return (
                              <button
                                key={limit}
                                type="button"
                                aria-pressed={selected}
                                onClick={() =>
                                  updateFilters((prev) => ({ ...prev, maxToolChars: limit }))
                                }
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
                          const active = filters.toolCategories[id]
                          const count = response.available_tool_counts[id]
                          return (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={active}
                              onClick={() =>
                                updateFilters((prev) => ({
                                  ...prev,
                                  toolCategories: {
                                    ...prev.toolCategories,
                                    [id]: !prev.toolCategories[id],
                                  },
                                }))
                              }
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
                onClick={() => updateFilters(() => cloneDefaultFilters())}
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
