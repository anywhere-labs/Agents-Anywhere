"use client"

// Export conversation context modal: lets users slice turn count, pick which content & tool categories
// (and tool verbosity/truncation) to include, inspect live char & token estimates + Markdown preview,
// and either copy to clipboard, download `.md`, or hand off directly to `/new` with an auto-attached `.md` file.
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
} from "lucide-react"
import { toast } from "sonner"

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
import { Input } from "@/components/ui/input"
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

const TURN_PRESETS: readonly (number | null)[] = [3, 5, 10, 20, null]
const TOOL_CHAR_LIMITS: readonly number[] = [500, 1500, 4000, 0]
const LARGE_TOKEN_THRESHOLD = 40_000

function formatCompactCount(n: number): string {
  return n.toLocaleString("en-US")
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
  const { t } = useI18n()
  const [options, setOptions] = useState<ExportContextOptions>(DEFAULT_EXPORT_CONTEXT_OPTIONS)
  const [customTurnsInput, setCustomTurnsInput] = useState("")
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

  const isPresetTurn = TURN_PRESETS.includes(options.maxTurns)
  const emptyExport = !result || result.charCount === 0
  const largeTokens = Boolean(result && result.estimatedTokens >= LARGE_TOKEN_THRESHOLD)

  const toggleToolCategory = (cat: ExportToolCategory) => {
    setOptions((prev) => ({
      ...prev,
      toolCategories: {
        ...prev.toolCategories,
        [cat]: !prev.toolCategories[cat],
      },
    }))
  }

  const handleLoadAll = async () => {
    if (!onLoadAllOlder || loadingAll) return
    setLoadingAll(true)
    try {
      await onLoadAllOlder()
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
    onOpenChange(false)
    onHandoff({
      file,
      markdown: result.markdown,
      fileName: result.fileName,
      estimatedTokens: result.estimatedTokens,
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(88dvh,46rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        <DialogHeader className="shrink-0 px-6 pt-5 pb-3">
          <DialogTitle>{t("exportContext.title")}</DialogTitle>
          <DialogDescription>{t("exportContext.description")}</DialogDescription>
        </DialogHeader>

        {result && (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-2">
            {/* Live metrics bar */}
            <div className="grid grid-cols-3 gap-2 rounded-2xl bg-card p-3">
              <div className="space-y-0.5">
                <p className="text-[11px] text-muted-foreground">{t("exportContext.statTurns")}</p>
                <p className="text-sm font-semibold text-foreground tabular-nums">
                  {result.includedTurns}
                  <span className="font-normal text-muted-foreground"> / {result.totalTurns}</span>
                </p>
              </div>
              <div className="space-y-0.5">
                <p className="text-[11px] text-muted-foreground">{t("exportContext.statChars")}</p>
                <p className="text-sm font-semibold text-foreground tabular-nums">
                  {formatCompactCount(result.charCount)}
                </p>
              </div>
              <div className="space-y-0.5">
                <p className="text-[11px] text-muted-foreground">{t("exportContext.statTokens")}</p>
                <p
                  className={cn(
                    "text-sm font-semibold tabular-nums",
                    largeTokens ? "text-warning" : "text-foreground"
                  )}
                >
                  ~{formatCompactCount(result.estimatedTokens)}
                </p>
              </div>
            </div>

            {largeTokens && (
              <div className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning">
                <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span className="leading-relaxed">{t("exportContext.largeWarning")}</span>
              </div>
            )}

            {hasMore && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/70 px-3 py-2 text-xs text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <HistoryIcon className="size-3.5 shrink-0" aria-hidden />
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

            {/* Turn scope selector */}
            <section className="space-y-2">
              <p className="text-xs font-medium text-foreground-secondary">{t("exportContext.turnScope")}</p>
              <div className="flex flex-wrap items-center gap-1.5">
                {TURN_PRESETS.map((preset) => {
                  const selected = options.maxTurns === preset
                  return (
                    <button
                      key={preset === null ? "all" : preset}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setCustomTurnsInput("")
                        setOptions((prev) => ({ ...prev, maxTurns: preset }))
                      }}
                      className={cn(
                        "h-7 cursor-pointer rounded-full border px-3 text-xs font-medium transition-colors",
                        selected
                          ? "border-foreground bg-foreground text-background"
                          : "border-border bg-transparent text-muted-foreground hover:border-border-strong hover:text-foreground"
                      )}
                    >
                      {preset === null
                        ? t("exportContext.scopeAll")
                        : t("exportContext.scopeRecent", { count: preset })}
                    </button>
                  )
                })}
                <div className="inline-flex items-center gap-1.5">
                  <Input
                    type="number"
                    min={1}
                    max={Math.max(1, result.totalTurns)}
                    inputMode="numeric"
                    value={customTurnsInput || (!isPresetTurn && options.maxTurns ? String(options.maxTurns) : "")}
                    placeholder={t("exportContext.scopeCustomPlaceholder")}
                    aria-label={t("exportContext.scopeCustom")}
                    onChange={(e) => {
                      const raw = e.target.value
                      setCustomTurnsInput(raw)
                      const parsed = Number.parseInt(raw, 10)
                      if (Number.isFinite(parsed) && parsed > 0) {
                        setOptions((prev) => ({ ...prev, maxTurns: parsed }))
                      } else if (raw === "") {
                        setOptions((prev) => ({ ...prev, maxTurns: null }))
                      }
                    }}
                    className="h-7 w-20 rounded-full px-2.5 text-xs tabular-nums"
                  />
                </div>
              </div>
            </section>

            {/* Content toggles */}
            <section className="space-y-2">
              <p className="text-xs font-medium text-foreground-secondary">{t("exportContext.contentSection")}</p>
              <div className="divide-y divide-border/60 rounded-2xl border border-border/70 bg-card/60">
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
                <div className="space-y-3 px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs font-medium text-foreground">
                      {t("exportContext.includeTools")}
                    </span>
                    <Switch
                      size="sm"
                      checked={options.includeTools}
                      onCheckedChange={(v) => setOptions((prev) => ({ ...prev, includeTools: v }))}
                    />
                  </div>

                  {options.includeTools && (
                    <div className="space-y-3 border-t border-border/60 pt-2.5">
                      <div className="space-y-1.5">
                        <p className="text-[11px] text-muted-foreground">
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
                                  "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors",
                                  active
                                    ? "border-foreground/80 bg-foreground/[0.08] font-medium text-foreground dark:bg-foreground/[0.14]"
                                    : "border-border bg-transparent text-muted-foreground hover:text-foreground"
                                )}
                              >
                                <span>{label}</span>
                                <span className="text-[11px] text-muted-foreground tabular-nums">
                                  {count}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <p className="text-[11px] text-muted-foreground">
                          {t("exportContext.toolDetail")}
                        </p>
                        <div className="inline-flex rounded-full border border-border/80 bg-background/70 p-0.5">
                          {(
                            [
                              ["summary", t("exportContext.toolDetailSummary")],
                              ["full", t("exportContext.toolDetailFull")],
                            ] as [ExportToolDetail, string][]
                          ).map(([mode, label]) => {
                            const selected = options.toolDetail === mode
                            return (
                              <button
                                key={mode}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => setOptions((prev) => ({ ...prev, toolDetail: mode }))}
                                className={cn(
                                  "h-6 cursor-pointer rounded-full px-3 text-xs font-medium transition-colors",
                                  selected
                                    ? "bg-foreground text-background"
                                    : "text-muted-foreground hover:text-foreground"
                                )}
                              >
                                {label}
                              </button>
                            )
                          })}
                        </div>
                      </div>

                      {options.toolDetail === "full" && (
                        <div className="space-y-1.5">
                          <p className="text-[11px] text-muted-foreground">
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
                                    "h-6 cursor-pointer rounded-full border px-2.5 text-[11px] font-medium tabular-nums transition-colors",
                                    selected
                                      ? "border-foreground bg-foreground text-background"
                                      : "border-border text-muted-foreground hover:text-foreground"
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
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* Collapsible Markdown preview */}
            <details className="aa-disclosure group/preview rounded-2xl border border-border/70 bg-card/60 px-3.5 py-2.5">
              <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground select-none transition-colors hover:text-foreground">
                <ChevronRightIcon className="size-3.5 shrink-0 transition-transform duration-150 group-open/preview:rotate-90" />
                <span className="min-w-0 truncate">
                  {t("exportContext.previewLabel", { name: result.fileName })}
                </span>
              </summary>
              <pre className="mt-2.5 max-h-56 overflow-auto rounded-xl bg-background/85 p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
                {result.markdown}
              </pre>
            </details>
          </div>
        )}

        <DialogFooter className="shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 px-6 py-4 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={emptyExport}
            onClick={handleDownload}
          >
            <DownloadIcon className="size-3.5" />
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
              {copiedJustNow ? <CheckIcon className="size-3.5 text-success" /> : <CopyIcon className="size-3.5" />}
              {t("exportContext.copy")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={emptyExport}
              onClick={handleHandoff}
            >
              {t("exportContext.handoff")}
              <ArrowRightIcon className="size-3.5" />
            </Button>
          </div>
        </DialogFooter>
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
    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">{label}</p>
        {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
      </div>
      <Switch size="sm" checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  )
}
