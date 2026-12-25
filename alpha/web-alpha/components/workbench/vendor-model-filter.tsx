"use client"

// Compact Vendor & Specific-Model visibility filter panel:
//   - Row of Vendor toggle chips (Anthropic / OpenAI / Google / DeepSeek / Kimi / MiniMax / Qwen / GLM)
//     so an agent can enable a single vendor, multiple vendors, or all vendors under a Profile in 1 click.
//   - Optional expandable per-model checklist grouped by vendor to pick specific models within a vendor.
//   - Always keeps at least 1 model selected when `requiredModelId` is provided.

import { useMemo, useState } from "react"
import { CheckIcon, ChevronRightIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  defaultVisibleBareModelIdsForAgent,
  groupModelsByVendor,
  nativeVendorsForAgent,
  vendorDisplayLabel,
  type ModelVendorId,
} from "@/lib/providers/vendor-models"
import { cn } from "@/lib/utils"

export interface VendorFilterModelItem {
  id: string
  displayName: string
}

/** Concise one-line badge label summarizing which vendors/models are currently enabled for an agent. */
export function summarizeVisibleVendors(
  models: readonly VendorFilterModelItem[],
  selectedIds: ReadonlySet<string>,
  isZh: boolean,
  t: (key: "gateway.vendorFilterAll" | "gateway.vendorFilterOnly" | "gateway.vendorFilterCustomCount", vars?: Record<string, string | number>) => string
): string {
  if (models.length === 0) return ""
  const allSelected = models.every((m) => selectedIds.has(m.id))
  if (allSelected) {
    return t("gateway.vendorFilterAll", { count: models.length })
  }
  const groups = groupModelsByVendor(models)
  const fullVendors: ModelVendorId[] = []
  let hasPartial = false
  let selectedTotal = 0
  for (const g of groups) {
    const count = g.models.filter((m) => selectedIds.has(m.id)).length
    selectedTotal += count
    if (count === g.models.length) {
      fullVendors.push(g.vendor)
    } else if (count > 0) {
      hasPartial = true
    }
  }
  if (!hasPartial && fullVendors.length > 0 && fullVendors.length <= 2) {
    const label = fullVendors.map((v) => vendorDisplayLabel(v, isZh)).join(" / ")
    return t("gateway.vendorFilterOnly", { vendors: label, count: selectedTotal })
  }
  return t("gateway.vendorFilterCustomCount", { count: selectedTotal })
}

export function VendorModelFilterPanel({
  agentId,
  models,
  selectedIds,
  requiredModelId = null,
  disabled = false,
  onChange,
}: {
  agentId: string
  models: readonly VendorFilterModelItem[]
  selectedIds: ReadonlySet<string>
  /** Primary/default model ID to auto-keep checked if the user tries to leave 0 selected. */
  requiredModelId?: string | null
  disabled?: boolean
  onChange: (nextIds: Set<string>) => void
}) {
  const { t, locale } = useI18n()
  const isZh = locale.toLowerCase().startsWith("zh")
  const [modelsOpen, setModelsOpen] = useState(false)

  const groups = useMemo(() => groupModelsByVendor(models), [models])
  const hasNativeVendor = Boolean(nativeVendorsForAgent(agentId))
  const totalSelected = useMemo(
    () => models.filter((m) => selectedIds.has(m.id)).length,
    [models, selectedIds]
  )

  const commit = (next: Set<string>) => {
    if (next.size === 0 && requiredModelId) {
      next.add(requiredModelId)
    }
    onChange(next)
  }

  const toggleVendor = (vendorModels: readonly VendorFilterModelItem[]) => {
    const allIn = vendorModels.every((m) => selectedIds.has(m.id))
    const next = new Set(selectedIds)
    if (allIn) {
      for (const m of vendorModels) next.delete(m.id)
      // Never allow emptying the entire list to 0
      if (next.size === 0) return
    } else {
      for (const m of vendorModels) next.add(m.id)
    }
    commit(next)
  }

  const toggleSingleModel = (modelId: string, checked: boolean) => {
    const next = new Set(selectedIds)
    if (checked) {
      next.add(modelId)
    } else {
      if (next.size <= 1) return
      next.delete(modelId)
    }
    commit(next)
  }

  const resetToNative = () => {
    const ids = defaultVisibleBareModelIdsForAgent(agentId, models, true)
    commit(new Set(ids))
  }

  const selectAll = () => {
    commit(new Set(models.map((m) => m.id)))
  }

  if (models.length === 0) return null

  return (
    <div
      data-slot="vendor-model-filter-panel"
      className="space-y-2.5 rounded-xl border border-border/70 bg-muted/20 px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          {t("gateway.vendorFilterSectionTitle")}
        </span>
        <div className="flex items-center gap-1">
          {hasNativeVendor && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled}
              onClick={resetToNative}
              className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t("gateway.vendorFilterResetNative")}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            onClick={selectAll}
            className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          >
            {t("gateway.vendorFilterSelectAll")}
          </Button>
        </div>
      </div>

      {/* Vendor Chips */}
      <div className="flex flex-wrap gap-1.5">
        {groups.map((g) => {
          const picked = g.models.filter((m) => selectedIds.has(m.id)).length
          const allIn = picked === g.models.length
          const someIn = picked > 0 && !allIn
          return (
            <button
              key={g.vendor}
              type="button"
              disabled={disabled}
              aria-pressed={picked > 0}
              onClick={() => toggleVendor(g.models)}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50",
                allIn
                  ? "border-foreground/30 bg-foreground text-background"
                  : someIn
                    ? "border-foreground/30 bg-secondary text-foreground"
                    : "border-border bg-card text-muted-foreground hover:border-foreground/25 hover:text-foreground"
              )}
            >
              {allIn && <CheckIcon className="size-3 shrink-0" aria-hidden="true" />}
              <span>{vendorDisplayLabel(g.vendor, isZh)}</span>
              <span className="opacity-70 tabular-nums">
                {someIn ? `${picked}/${g.models.length}` : g.models.length}
              </span>
            </button>
          )
        })}
      </div>

      {/* Collapsible per-model checklist */}
      <div>
        <button
          type="button"
          onClick={() => setModelsOpen((o) => !o)}
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronRightIcon
            className={cn("size-3 transition-transform duration-150", modelsOpen && "rotate-90")}
            aria-hidden="true"
          />
          <span className="tabular-nums">
            {t("gateway.vendorFilterSpecificToggle", {
              selected: totalSelected,
              total: models.length,
            })}
          </span>
        </button>

        {modelsOpen && (
          <div className="mt-2 max-h-44 space-y-2 overflow-y-auto rounded-lg border border-border/60 bg-background/60 p-2.5">
            {groups.map((g) => (
              <div key={g.vendor} className="space-y-1">
                <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  {vendorDisplayLabel(g.vendor, isZh)}
                </div>
                <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {g.models.map((m) => {
                    const isChecked = selectedIds.has(m.id)
                    return (
                      <label
                        key={m.id}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-surface-hover"
                      >
                        <Checkbox
                          checked={isChecked}
                          disabled={disabled || (isChecked && totalSelected <= 1)}
                          onCheckedChange={(v) => toggleSingleModel(m.id, Boolean(v))}
                        />
                        <span className="min-w-0 truncate text-foreground" title={m.id}>
                          {m.displayName}
                        </span>
                      </label>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
