"use client"

// The agent's session options in the composer's bottom row (after Effi Cloud's config.tsx): a model chip ("Opus 5.5 ·
// High ⌄") whose menu lists the models, the thinking levels and any other option; and the permission mode as its own
// chip — an icon for how much the agent may do unasked (amber when it asks nothing) and the mode's name. Each choice
// goes through set_config (before the conversation exists: kept and passed to create).
import type * as React from "react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClipboardListIcon,
  EyeIcon,
  LoaderCircleIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { InputGroupButton } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { useIsMobile } from "@/hooks/use-mobile"
import type { SelectionValue } from "@/lib/aap/web-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { cleanModelDisplayName } from "@/lib/providers/vendor-models"
import type { ConfigOption, ConfigTone } from "@/lib/types/v3"
import {
  formatUsageAge,
  formatUsageReset,
  usageWindowKey,
  usePickerUsageExpanded,
  useSubscriptionUsage,
  useUsageClock,
  type UsageTunnelDevice,
} from "@/lib/workbench/subscription-usage"
import { cn } from "@/lib/utils"

export interface ModelUsageContext {
  tunnelManager: DeviceTunnelManager | null
  device: UsageTunnelDevice | null
  agentId: string
  supported: boolean
}

type Choice = ConfigOption["options"][number]

export const isPermissionOption = (o: ConfigOption) =>
  o.kind !== "toggle" && (o.category === "permission" || (!o.category && o.id === "permission"))
export const isModeOption = (o: ConfigOption) =>
  o.kind !== "toggle" &&
  (o.category === "mode" ||
    o.category === "permission" ||
    (!o.category && (o.id === "mode" || o.id === "permission")))
export const isModelOption = (o: ConfigOption) => o.category === "model" || (!o.category && o.id === "model")
export const isThoughtOption = (o: ConfigOption) =>
  o.category === "thought_level" ||
  o.category === "effort" ||
  o.category === "reasoning" ||
  (!o.category && /^(effort|reasoning_effort|thought_level|thinking)$/.test(o.id))

/**
 * Splits raw session options into the composer's visual slots:
 * - `mode`: right-hand permission chip (explicit `permission` wins; otherwise a non-overflow `mode` such as
 *   Claude Code / Codex / Antigravity / Orches permissions).
 * - `model` & `thought`: top Codex-style compact card (single-row model trigger + effort readout + effort slider).
 * - `rest`: rendered below Subscription Usage, with non-toggle options (e.g. DSH's conversation "Agent 模式") first
 *   and collapsed by default, followed by boolean toggles (e.g. Plan mode, Agent Teams).
 */
export function partitionConfigOptions(config: ConfigOption[] | undefined) {
  const options = config ?? []
  const mode =
    options.find(isPermissionOption) ??
    options.find((o) => isModeOption(o) && o.placement !== "overflow")
  const model = options.find((o) => o !== mode && isModelOption(o))
  const thought = options.find((o) => o !== model && o !== mode && isThoughtOption(o))
  const rawRest = options.filter((o) => o !== mode && o !== model && o !== thought)
  const rest = [
    ...rawRest.filter((o) => !switchValues(o)),
    ...rawRest.filter((o) => Boolean(switchValues(o))),
  ]
  return { options, mode, model, thought, rest }
}

const ON = /^(true|on|enabled?)$/i
const OFF = /^(false|off|disabled?)$/i
function switchValues(o: ConfigOption) {
  if (o.options.length !== 2) return null
  const on = o.options.find((x) => ON.test(x.value) || ON.test(x.name))
  const off = o.options.find((x) => OFF.test(x.value) || OFF.test(x.name))
  return on && off && on !== off ? { on: on.value, off: off.value } : null
}

export interface ChipLayoutInput {
  availableWidth: number
  hasModel: boolean
  modelFullWidth: number
  hasMode: boolean
  modeFullWidth: number
  iconWidth?: number
}

export interface ChipLayoutResult {
  compactModel: boolean
  compactMode: boolean
}

/**
 * Decides whether the permission mode chip and/or model chip should collapse cleanly to a single circular icon button
 * instead of truncating half-way with an ellipsis.
 *
 * Priority:
 *  1. Both full if both fit completely.
 *  2. Always collapse permission mode to its semantic shield/lock/eye/plan icon first so the model menu stays visible.
 *  3. Never collapse the model chip while leaving the permission label expanded: if the full model label still cannot
 *     fit alongside the permission icon, collapse both to circular icons so right-side Stop/Send buttons never overflow.
 */
export function resolveChipLayout({
  availableWidth,
  hasModel,
  modelFullWidth,
  hasMode,
  modeFullWidth,
  iconWidth = 32,
}: ChipLayoutInput): ChipLayoutResult {
  if (availableWidth <= 0) {
    return { compactModel: false, compactMode: false }
  }
  const mFull = hasModel ? modelFullWidth : 0
  const pFull = hasMode ? modeFullWidth : 0
  const pIcon = hasMode ? Math.min(iconWidth, pFull || iconWidth) : 0

  if (mFull + pFull <= availableWidth) {
    return { compactModel: false, compactMode: false }
  }
  if (hasMode && mFull + pIcon <= availableWidth) {
    return { compactModel: false, compactMode: true }
  }
  return { compactModel: hasModel, compactMode: hasMode }
}

const TRIGGER =
  "h-8 min-w-0 gap-1 rounded-full px-2.5 text-sm font-normal text-muted-foreground hover:text-foreground aria-expanded:bg-surface-hover aria-expanded:text-foreground"

/**
 * Geometry of the effort slider, in px: an h-5 track with an h-4 × w-6 thumb, inset 2px on every side — the same
 * nesting as the app's switch, so at either end the two pills' end caps are concentric.
 */
const TRACK_H = 20
const THUMB_H = 16
const THUMB_W = 24
const INSET = (TRACK_H - THUMB_H) / 2
/** Thumb centre at either end of its travel; the caps then share a centre with the track's. */
const EDGE = THUMB_W / 2 + INSET

type Level = "read" | "plan" | "ask" | "auto" | "all"
const LEVEL_ICON: Record<Level, React.ReactNode> = {
  read: <EyeIcon />,
  plan: <ClipboardListIcon />,
  ask: <LockIcon />,
  auto: <ShieldIcon />,
  all: <ShieldAlertIcon />,
}

/**
 * How much a permission mode lets the agent do unasked.
 * Respects explicit AAP `tone` first (`danger` / `warning` / `neutral` / `info`) before value heuristics.
 */
export function modeLevel(value: string, tone?: ConfigTone): Level {
  const v = value.toLowerCase()
  if (tone === "danger") return "all"
  if (tone === "warning") return /bypass|full|yolo|danger|never|turbo/.test(v) ? "all" : "auto"
  if (/request[-_]?review/.test(v)) return "ask"
  if (/plan/.test(v)) return "plan"
  if (/read|review/.test(v)) return "read"
  if (tone === "default" || tone === "accent" || tone === "success") {
    if (/accept|auto|edit|write|agent|bypass/.test(v)) return "auto"
    return "ask"
  }
  if (/bypass|full|yolo|danger|never|turbo/.test(v)) return "all"
  if (/accept|auto|edit|write|agent/.test(v)) return "auto"
  return "ask"
}

export function isWarningModeChoice(
  choice: { value: string; tone?: ConfigTone },
  optionTone?: ConfigTone,
  anyOptionHasTone?: boolean
): boolean {
  const tone = choice.tone ?? optionTone
  if (tone === "danger" || tone === "warning") return true
  if (tone === "default" || tone === "accent" || tone === "success") return false
  if (anyOptionHasTone) return false
  return modeLevel(choice.value) === "all"
}

function ModePicker({
  option,
  agent,
  onChange,
  disabled,
  compact = false,
}: {
  option: ConfigOption
  agent: string
  onChange: (id: string, value: SelectionValue) => void
  disabled?: boolean
  compact?: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const cur: Choice = option.options.find((x) => x.value === option.current) ?? {
    value: option.current,
    name: option.current,
  }
  const anyOptionHasTone = option.options.some((o) => o.tone !== undefined)
  const level = modeLevel(cur.value, cur.tone ?? option.tone)
  const curIsWarning = isWarningModeChoice(cur, option.tone, anyOptionHasTone)
  const isDisabled = disabled || option.disabled || option.options.length === 0
  const ariaLabel = `${option.name}: ${cur.name}`
  const dense = option.options.length > 5

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      const el = listRef.current
      if (!el) return
      const checked = el.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      if (checked && checked.offsetTop > el.clientHeight * 0.6) {
        checked.scrollIntoView({ block: "center" })
      } else {
        el.scrollTop = 0
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <InputGroupButton
            size={compact ? "icon-sm" : "sm"}
            variant="ghost"
            disabled={isDisabled}
            data-compact={compact ? "true" : "false"}
            title={option.disabled_reason ?? (compact ? ariaLabel : undefined)}
            aria-label={ariaLabel}
            className={cn(
              TRIGGER,
              compact ? "size-8 shrink-0 p-0 [&_svg]:size-4" : "shrink-0 whitespace-nowrap [&_svg]:size-[15px]",
              curIsWarning && "text-warning hover:text-warning"
            )}
          />
        }
      >
        {LEVEL_ICON[level]}
        {!compact && (
          <>
            <span className="whitespace-nowrap">{cur.name}</span>
            <ChevronDownIcon className="size-3.5! shrink-0 opacity-60" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-72 max-w-[calc(100vw-1rem)] overflow-hidden p-0">
        <div
          ref={listRef}
          className="aa-picker-scroll max-h-[min(24rem,calc(var(--available-height)-12px))] overflow-x-hidden overflow-y-auto overscroll-contain p-1.5"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("composer.permissions", { agent })}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={option.current}
              onValueChange={(v) => v !== option.current && onChange(option.id, String(v))}
            >
              {option.options.map((o) => {
                const itemLevel = modeLevel(o.value, o.tone)
                const itemIsWarning = isWarningModeChoice(o, undefined, anyOptionHasTone)
                return (
                  <DropdownMenuRadioItem
                    key={o.value}
                    value={o.value}
                    closeOnClick
                    title={o.description}
                    className={cn("items-start", dense ? "py-1.5" : "py-2")}
                  >
                    <span
                      className={cn("mt-0.5 flex [&_svg]:size-4", itemIsWarning && "text-warning")}
                    >
                      {LEVEL_ICON[itemLevel]}
                    </span>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{o.name}</span>
                      {o.description && (
                        <span
                          className={cn(
                            "text-xs text-muted-foreground",
                            dense ? "truncate" : "whitespace-normal"
                          )}
                        >
                          {o.description}
                        </span>
                      )}
                    </span>
                  </DropdownMenuRadioItem>
                )
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const modelName = (c: Choice) =>
  cleanModelDisplayName(c.name.replace(/\s*\((recommended|latest)\)\s*$/i, ""))

export interface ConfigPickerSummary {
  hasModelPicker: boolean
  modelLabel: string
  levelText: string | null
  hasModePicker: boolean
  modeLabel: string
  modeLevel: Level
}

export function resolveConfigPickerSummary(
  config: ConfigOption[] | undefined,
  agent: string,
  defaultModelLabel: string
): ConfigPickerSummary {
  const { mode, model, thought, rest } = partitionConfigOptions(config)

  const curModel = model?.options.find((x) => x.value === model.current)
  const modelLabel = model
    ? curModel
      ? modelName(curModel)
      : !model.current || model.current === "default"
        ? defaultModelLabel
        : cleanModelDisplayName(model.current) || defaultModelLabel
    : agent
  const level = thought?.options.find((x) => x.value === thought.current)
  const levelText = level && level.value !== "default" ? (level.short_label || level.name) : null

  const curMode: Choice | null = mode
    ? (mode.options.find((x) => x.value === mode.current) ?? { value: mode.current, name: mode.current })
    : null

  return {
    hasModelPicker: Boolean(model || thought || rest.length > 0),
    modelLabel,
    levelText,
    hasModePicker: Boolean(mode),
    modeLabel: curMode?.short_label || curMode?.name || "",
    modeLevel: curMode ? modeLevel(curMode.value, curMode.tone ?? mode?.tone) : "ask",
  }
}

/**
 * Hidden off-flow measurement spans rendered inside the composer bottom bar so the bar can measure the exact natural
 * pixel widths of both full chips without ever triggering a collapse/expand feedback loop.
 */
export function ConfigPickerProbes({
  config,
  agent,
  modelProbeRef,
  modeProbeRef,
}: {
  config?: ConfigOption[]
  agent: string
  modelProbeRef: React.RefObject<HTMLSpanElement | null>
  modeProbeRef: React.RefObject<HTMLSpanElement | null>
}) {
  const { t } = useI18n()
  const summary = resolveConfigPickerSummary(config, agent, t("composer.defaultModel"))
  if (!summary.hasModelPicker && !summary.hasModePicker) return null
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible absolute top-0 left-0 -z-10 flex w-max items-center whitespace-nowrap select-none"
    >
      {summary.hasModelPicker && (
        <span
          ref={modelProbeRef}
          className={cn(TRIGGER, "inline-flex shrink-0 items-center border border-transparent whitespace-nowrap")}
        >
          <span>{summary.modelLabel}</span>
          {summary.levelText && <span className="opacity-70">{summary.levelText}</span>}
          <ChevronDownIcon className="size-3.5! shrink-0" />
        </span>
      )}
      {summary.hasModePicker && (
        <span
          ref={modeProbeRef}
          className={cn(
            TRIGGER,
            "inline-flex shrink-0 items-center border border-transparent whitespace-nowrap [&_svg]:size-[15px]"
          )}
        >
          {LEVEL_ICON[summary.modeLevel]}
          <span>{summary.modeLabel}</span>
          <ChevronDownIcon className="size-3.5! shrink-0" />
        </span>
      )}
    </div>
  )
}

function Radio({
  option,
  onChange,
  label,
  closeOnClick = true,
  onPicked,
}: {
  option: ConfigOption
  onChange: (id: string, value: SelectionValue) => void
  label?: string
  closeOnClick?: boolean
  onPicked?: () => void
}) {
  // Choices with a group (a model's provider) are listed under it, so the names keep the whole row.
  const groups: { name: string | undefined; items: Choice[] }[] = []
  for (const o of option.options) {
    const last = groups[groups.length - 1]
    if (last && last.name === o.group) last.items.push(o)
    else groups.push({ name: o.group, items: [o] })
  }
  return (
    <DropdownMenuGroup>
      {label && <DropdownMenuLabel>{label}</DropdownMenuLabel>}
      <DropdownMenuRadioGroup
        value={option.current}
        onValueChange={(v) => {
          if (v !== option.current) onChange(option.id, String(v))
          onPicked?.()
        }}
      >
        {groups.map((g, i) => (
          <div key={`${g.name ?? ""}-${i}`} role="presentation">
            {g.name && groups.length > 1 && (
              <div className="truncate px-2 pt-2 pb-1 text-xs text-muted-foreground">{g.name}</div>
            )}
            {g.items.map((o) => (
              <DropdownMenuRadioItem
                key={o.value}
                value={o.value}
                disabled={option.disabled}
                closeOnClick={closeOnClick}
                title={option.disabled_reason ?? o.description}
              >
                <span className="min-w-0 truncate">{isModelOption(option) ? modelName(o) : o.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </div>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
  )
}

function MultiChoiceList({
  option,
  onChange,
  label,
}: {
  option: ConfigOption
  onChange: (id: string, value: SelectionValue) => void
  label?: string
}) {
  const selected = new Set(option.values ?? (option.current ? [option.current] : []))
  return (
    <DropdownMenuGroup>
      {label && <DropdownMenuLabel>{label}</DropdownMenuLabel>}
      {option.options.map((opt) => (
        <DropdownMenuCheckboxItem
          key={opt.value}
          checked={selected.has(opt.value)}
          disabled={option.disabled}
          title={option.disabled_reason ?? opt.description}
          onCheckedChange={(checked) => {
            const next = new Set(selected)
            if (checked) next.add(opt.value)
            else next.delete(opt.value)
            onChange(option.id, [...next])
          }}
        >
          <span className="min-w-0 truncate">{opt.name}</span>
        </DropdownMenuCheckboxItem>
      ))}
    </DropdownMenuGroup>
  )
}

function ScrollableSubmenuBody({
  open,
  children,
}: {
  open: boolean
  children: React.ReactNode
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      const el = scrollRef.current
      if (!el) return
      const checked = el.querySelector<HTMLElement>('[aria-checked="true"]')
      if (checked && checked.offsetTop > el.clientHeight * 0.6) {
        checked.scrollIntoView({ block: "center" })
      } else {
        el.scrollTop = 0
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  return (
    <div
      ref={scrollRef}
      className="aa-picker-scroll max-h-[min(24rem,calc(var(--available-height)-16px))] overflow-x-hidden overflow-y-auto overscroll-contain p-1.5"
    >
      {children}
    </div>
  )
}

function PickerUsageSection({
  usageContext,
  open,
  withSeparator,
}: {
  usageContext: ModelUsageContext
  open: boolean
  withSeparator: boolean
}) {
  const { t, locale } = useI18n()
  const deviceId = usageContext.device?.id ?? null
  const online = usageContext.device?.presence === "online"
  const active = usageContext.supported && online && Boolean(usageContext.agentId)
  const [expanded, setExpanded] = usePickerUsageExpanded(deviceId, usageContext.agentId)
  const { usage, loading, error, fetchedAt, liveAt, refresh } = useSubscriptionUsage({
    tunnelManager: usageContext.tunnelManager,
    device: usageContext.device,
    agentId: usageContext.agentId,
    enabled: open && active && expanded,
  })

  const hasValidUsage = Boolean(usage && usage.status === "ok")
  const clockNow = useUsageClock(open && active && expanded && hasValidUsage)

  if (!active) return null

  const referenceNow = usage ? Math.max(clockNow, usage.queried_at, fetchedAt, liveAt) : Math.max(clockNow, fetchedAt)
  const ageLabel =
    hasValidUsage && usage ? formatUsageAge(usage.queried_at, referenceNow, locale, t("models.usageAgeJustNow")) : null

  let body: React.ReactNode = null
  if (expanded) {
    if (error && !hasValidUsage) {
      body = <p className="text-xs text-muted-foreground">{t("models.usageError", { error })}</p>
    } else if (!usage) {
      body = (
        <div role="status" aria-busy="true" className="space-y-2">
          <span className="sr-only">{t("common.loading")}</span>
          <div aria-hidden="true" className="flex items-center justify-between gap-2">
            <Skeleton className="h-3 w-14 rounded-full bg-foreground/10" />
            <Skeleton className="h-3 w-12 rounded-full bg-foreground/10" />
          </div>
          <Skeleton aria-hidden="true" className="h-1 w-full rounded-full bg-foreground/10" />
          <div aria-hidden="true" className="flex items-center justify-between gap-2 pt-0.5">
            <Skeleton className="h-3 w-16 rounded-full bg-foreground/10" />
            <Skeleton className="h-3 w-10 rounded-full bg-foreground/10" />
          </div>
          <Skeleton aria-hidden="true" className="h-1 w-full rounded-full bg-foreground/10" />
        </div>
      )
    } else if (usage.status === "signed_out") {
      body = <p className="text-xs text-muted-foreground">{t("models.signedOut", { agent: usageContext.agentId })}</p>
    } else if (usage.status === "expired") {
      body = <p className="text-xs text-muted-foreground">{t("models.expired")}</p>
    } else if (usage.status === "refresh_pending") {
      body = <p className="text-xs text-muted-foreground">{t("models.refreshPending", { agent: usageContext.agentId })}</p>
    } else if (usage.status === "error") {
      body = <p className="text-xs text-muted-foreground">{t("models.usageError", { error: usage.error ?? "" })}</p>
    } else if (usage.windows.length === 0) {
      body = (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">{t("models.noWindows")}</p>
          {error && <p className="text-[11px] text-muted-foreground">{t("models.usageError", { error })}</p>}
        </div>
      )
    } else {
      body = (
        <div className="space-y-2">
          {usage.windows.map((window) => {
            const percent = Math.min(100, Math.max(0, window.used_percent))
            const resets = window.resets_at
              ? formatUsageReset(window.resets_at, referenceNow, locale, (when) => t("models.resetsIn", { when }))
              : null
            const key = usageWindowKey(window.name)
            return (
              <div key={window.name} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate text-foreground/90">{key ? t(key) : window.name}</span>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                    {t("models.used", { percent: Math.round(percent) })}
                    {resets ? ` · ${resets}` : ""}
                  </span>
                </div>
                <div
                  className="h-1 overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-label={key ? t(key) : window.name}
                  aria-valuenow={Math.round(percent)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none",
                      percent >= 90 ? "bg-destructive" : "bg-foreground/80"
                    )}
                    style={{ width: `${percent}%` }}
                  />
                </div>
              </div>
            )
          })}
          {error && <p className="text-[11px] text-muted-foreground">{t("models.usageError", { error })}</p>}
        </div>
      )
    }
  }

  return (
    <>
      {withSeparator && <DropdownMenuSeparator className="shrink-0" />}
      <div className="shrink-0 px-1 py-0.5" data-slot="picker-usage" data-expanded={expanded ? "true" : "false"}>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-expanded={expanded}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              setExpanded(!expanded)
            }}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-xl px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 focus-visible:outline-none"
          >
            <ChevronDownIcon
              className={cn(
                "size-3.5 shrink-0 opacity-75 motion-safe:transition-transform motion-safe:duration-150",
                !expanded && "-rotate-90"
              )}
            />
            <span className="shrink-0 font-medium">{t("models.usage")}</span>
            {expanded && usage?.plan && <span className="truncate font-normal opacity-80">· {usage.plan}</span>}
          </button>
          {expanded && (
            <div className="mr-1 flex shrink-0 items-center gap-1">
              {ageLabel && (
                <span className="text-[11px] tabular-nums text-muted-foreground" data-slot="usage-updated-age">
                  {ageLabel}
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={t("common.refresh")}
                disabled={loading}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  void refresh()
                }}
              >
                <RefreshCwIcon className={cn("size-3", loading && "animate-spin")} />
              </Button>
            </div>
          )}
        </div>
        <div
          className={cn(
            "grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200",
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          )}
        >
          <div className="overflow-hidden">{expanded && <div className="px-2 pt-1 pb-2">{body}</div>}</div>
        </div>
      </div>
    </>
  )
}

/**
 * Thinking effort as the app's switch, stretched into a slider: a white capsule fill follows the selected stop, a
 * dark thumb pill sits inset 2px so the caps stay concentric, and a dot marks every level. It does not drag: hovering
 * previews the name of the nearest level, and a click selects it — the fill and thumb land on the nearest dot.
 */
function EffortSlider({
  option,
  label,
  onChange,
  hideHeader = false,
  onHoverIndexChange,
}: {
  option: ConfigOption
  label: string
  onChange: (id: string, value: SelectionValue) => void
  hideHeader?: boolean
  onHoverIndexChange?: (index: number | null) => void
}) {
  const levels = option.options
  const trackRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  // Defer tabIndex={0} by one animation frame so FloatingFocusManager focuses the menu popup on open
  // instead of jumping focus (and scrolling long model lists) down to the thinking slider.
  const [focusable, setFocusable] = useState(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => setFocusable(true))
    return () => cancelAnimationFrame(frame)
  }, [])
  const last = Math.max(0, levels.length - 1)
  const rawIndex = levels.findIndex((o) => o.value === option.current)
  const index = Math.max(0, rawIndex)
  const ratio = last === 0 ? 0 : index / last
  const shown = hover !== null ? Math.min(last, Math.max(0, hover)) : rawIndex
  const shownLabel =
    shown >= 0 ? (levels[shown]?.name ?? option.current) : option.current && option.current !== "default" ? option.current : "—"
  // The thumb's centre travels between the two concentric end positions.
  const position = `calc(${EDGE}px + ${ratio} * (100% - ${EDGE * 2}px))`

  const updateHover = (next: number | null) => {
    setHover(next)
    onHoverIndexChange?.(next)
  }

  const nearest = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= EDGE * 2) return 0
    const ratio = (clientX - rect.left - EDGE) / (rect.width - EDGE * 2)
    return Math.min(last, Math.max(0, Math.round(ratio * last)))
  }
  const select = (value: number) => {
    if (option.disabled) return
    const next = levels[Math.min(last, Math.max(0, value))]
    if (next && next.value !== option.current) onChange(option.id, next.value)
  }
  const step = (delta: number) => select(index + delta)

  if (!levels.length) return null
  return (
    <div className={cn("px-2", hideHeader ? "pt-1.5 pb-2" : "pt-1 pb-2")}>
      {!hideHeader && (
        <div className="relative flex h-6 items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">{label}</span>
          <span
            className={cn(
              "absolute left-1/2 -translate-x-1/2",
              hover === null || shown === rawIndex ? "font-medium text-foreground" : "text-muted-foreground"
            )}
          >
            {shownLabel}
          </span>
          <span className="max-w-24 truncate text-muted-foreground">{levels[last]?.name}</span>
        </div>
      )}
      <div
        ref={trackRef}
        role="slider"
        tabIndex={option.disabled || !focusable ? -1 : 0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={index}
        aria-valuetext={levels[index]?.name}
        aria-disabled={option.disabled || undefined}
        onKeyDown={(event) => {
          if (option.disabled) return
          if (event.key === "ArrowRight" || event.key === "ArrowUp") step(1)
          else if (event.key === "ArrowLeft" || event.key === "ArrowDown") step(-1)
          else if (event.key === "Home") select(0)
          else if (event.key === "End") select(last)
          else return
          event.preventDefault()
        }}
        onMouseMove={(event) => {
          if (!option.disabled) updateHover(nearest(event.clientX))
        }}
        onMouseLeave={() => updateHover(null)}
        onClick={(event) => {
          if (!option.disabled) select(nearest(event.clientX))
        }}
        className={cn(
          "relative h-5 select-none rounded-full bg-secondary focus-visible:ring-[3px] focus-visible:ring-ring/30 focus-visible:outline-none",
          option.disabled ? "opacity-40" : "cursor-pointer"
        )}
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 rounded-full bg-foreground transition-[width]"
          style={{ width: `calc(${EDGE * 2}px + ${ratio} * (100% - ${EDGE * 2}px))` }}
        />
        {levels.map((level, i) => (
          <span
            key={level.value}
            aria-hidden
            className={cn(
              "pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full",
              i <= index ? "bg-secondary" : "bg-foreground/25"
            )}
            style={{ left: `calc(${EDGE}px + ${last === 0 ? 0 : i / last} * (100% - ${EDGE * 2}px))` }}
          />
        ))}
        <span
          aria-hidden
          className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-background shadow-sm transition-[left] dark:bg-secondary"
          style={{ left: position, width: THUMB_W, height: THUMB_H }}
        />
      </div>
    </div>
  )
}

/**
 * `place="model"`: the model / thinking / other options chip on the left; `place="mode"`: the permission chip on the
 * right. `loading`: the agent has not reported its options yet.
 */
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export function shouldAnimateMobilePickerMorph(
  fromHeight: number | null,
  toHeight: number,
  reducedMotion: boolean
): boolean {
  if (fromHeight === null || reducedMotion) return false
  return Math.abs(toHeight - fromHeight) >= 2
}

export function calibrateMorphBottomPin(input: {
  initLeft: number
  initBottom: number
  targetLeft: number
  targetBottom: number
  actualLeft: number
  actualBottom: number
}): { left: number; bottom: number; adjusted: boolean } {
  const dy = input.actualBottom - input.targetBottom
  const dx = input.targetLeft - input.actualLeft
  const adjustY = Math.abs(dy) > 0.25
  const adjustX = Math.abs(dx) > 0.25
  return {
    left: adjustX ? input.initLeft + dx : input.initLeft,
    bottom: adjustY ? input.initBottom + dy : input.initBottom,
    adjusted: adjustX || adjustY,
  }
}

export function ConfigPickers({
  config,
  agent,
  onChange,
  disabled,
  loading,
  place,
  compact = false,
  usageContext,
}: {
  config?: ConfigOption[]
  agent: string
  onChange: (configId: string, value: SelectionValue) => void
  disabled?: boolean
  loading?: boolean
  place: "model" | "mode"
  /** When true, collapses the chip cleanly to a single circular icon button (zero half-truncated ellipsis). */
  compact?: boolean
  usageContext?: ModelUsageContext
}) {
  const { t } = useI18n()
  const phone = useIsMobile()
  const [open, setOpen] = useState(false)
  const [openSubId, setOpenSubId] = useState<string | null>(null)
  const [morphDir, setMorphDir] = useState<"forward" | "back" | null>(null)
  const [hoverEffortIndex, setHoverEffortIndex] = useState<number | null>(null)
  const [menuCardEl, setMenuCardEl] = useState<HTMLDivElement | null>(null)
  const menuContentRef = useRef<HTMLDivElement>(null)
  const morphFromHeightRef = useRef<number | null>(null)
  const morphAnchorRef = useRef<{ left: number; bottom: number } | null>(null)

  const navigateMobileSub = (nextSubId: string | null) => {
    const contentEl = menuContentRef.current
    if (phone && contentEl && nextSubId !== openSubId) {
      morphFromHeightRef.current = contentEl.getBoundingClientRect().height
      const popupEl = contentEl.closest<HTMLElement>('[data-slot="dropdown-menu-content"]')
      const positionerEl = popupEl?.parentElement ?? null
      if (popupEl?.dataset.side === "top" && positionerEl) {
        const rect = positionerEl.getBoundingClientRect()
        morphAnchorRef.current = { left: rect.left, bottom: rect.bottom }
      } else {
        morphAnchorRef.current = null
      }
      setMorphDir(nextSubId ? "forward" : "back")
    }
    setOpenSubId(nextSubId)
  }

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (!nextOpen) {
      morphFromHeightRef.current = null
      morphAnchorRef.current = null
      setMorphDir(null)
      setOpenSubId(null)
      setHoverEffortIndex(null)
    }
  }

  // Smoothly animate the mobile popover height when drilling into / returning from the model list or sub-options.
  // While morphing a top-anchored popup (`side="top"`), lock the Floating UI positioner to its exact bottom edge so
  // the card stretches purely upward (and contracts purely downward) with zero 1-frame ResizeObserver jitter.
  useIsomorphicLayoutEffect(() => {
    const el = menuContentRef.current
    const popupEl = el?.closest<HTMLElement>('[data-slot="dropdown-menu-content"]') ?? null
    const positionerEl = popupEl?.parentElement ?? null
    const releasePositionerPin = () => {
      if (!positionerEl) return
      delete positionerEl.dataset.aaMorphAnchor
      positionerEl.style.removeProperty("--aa-morph-left")
      positionerEl.style.removeProperty("--aa-morph-bottom")
    }

    if (!open || !phone || !el) {
      morphFromHeightRef.current = null
      morphAnchorRef.current = null
      releasePositionerPin()
      if (el) {
        el.style.height = ""
        el.style.transition = ""
        el.style.overflowY = ""
      }
      return
    }
    const fromHeight = morphFromHeightRef.current
    const anchorRect = morphAnchorRef.current
    morphFromHeightRef.current = null
    morphAnchorRef.current = null
    if (fromHeight === null) return

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches

    // Measure the natural target height (already clamped by CSS max-h) before starting the height transition.
    el.style.transition = ""
    el.style.height = ""
    el.style.overflowY = ""
    const toHeight = el.getBoundingClientRect().height

    // Pre-align scroll offset to the checked option using target height so it never jumps at animation end.
    const checked = el.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
    if (checked && checked.offsetTop > toHeight * 0.6) {
      el.scrollTop = Math.max(0, checked.offsetTop - toHeight / 2 + checked.offsetHeight / 2)
    } else {
      el.scrollTop = 0
    }

    if (!shouldAnimateMobilePickerMorph(fromHeight, toHeight, reducedMotion)) {
      releasePositionerPin()
      return
    }

    el.style.height = `${fromHeight}px`
    el.style.overflowY = "hidden"

    const pinnedTop = Boolean(positionerEl && popupEl?.dataset.side === "top" && anchorRect)
    if (pinnedTop && positionerEl && anchorRect) {
      const initBottom = document.documentElement.clientHeight - anchorRect.bottom
      positionerEl.style.setProperty("--aa-morph-left", `${anchorRect.left}px`)
      positionerEl.style.setProperty("--aa-morph-bottom", `${initBottom}px`)
      positionerEl.dataset.aaMorphAnchor = "top"
      // Self-calibrate against any visualViewport, scrollbar, or containing-block offset before first paint.
      const actual = positionerEl.getBoundingClientRect()
      const calibrated = calibrateMorphBottomPin({
        initLeft: anchorRect.left,
        initBottom,
        targetLeft: anchorRect.left,
        targetBottom: anchorRect.bottom,
        actualLeft: actual.left,
        actualBottom: actual.bottom,
      })
      if (calibrated.adjusted) {
        positionerEl.style.setProperty("--aa-morph-bottom", `${calibrated.bottom}px`)
        positionerEl.style.setProperty("--aa-morph-left", `${calibrated.left}px`)
      }
    } else {
      void el.offsetHeight
    }

    el.style.transition = "height 240ms cubic-bezier(0.22, 1, 0.36, 1)"
    el.style.height = `${toHeight}px`

    let finished = false
    let releaseFrame1 = 0
    let releaseFrame2 = 0
    const finishMorph = () => {
      if (finished) return
      finished = true
      el.removeEventListener("transitionend", onEnd)
      window.clearTimeout(timer)
      el.style.height = ""
      el.style.transition = ""
      el.style.overflowY = ""
      if (pinnedTop) {
        // Wait two frames while still bottom-pinned so Floating UI's async ResizeObserver commits final coordinates.
        releaseFrame1 = requestAnimationFrame(() => {
          releaseFrame2 = requestAnimationFrame(() => {
            releasePositionerPin()
          })
        })
      }
    }
    const onEnd = (ev: TransitionEvent) => {
      if (ev.target === el && ev.propertyName === "height") finishMorph()
    }
    el.addEventListener("transitionend", onEnd)
    const timer = window.setTimeout(finishMorph, 300)
    return () => {
      el.removeEventListener("transitionend", onEnd)
      window.clearTimeout(timer)
      if (releaseFrame1) cancelAnimationFrame(releaseFrame1)
      if (releaseFrame2) cancelAnimationFrame(releaseFrame2)
      el.style.height = ""
      el.style.transition = ""
      el.style.overflowY = ""
      releasePositionerPin()
    }
  }, [open, openSubId, phone])

  useEffect(() => {
    if (!open || phone) return
    const frame = requestAnimationFrame(() => {
      const el = menuContentRef.current
      if (!el) return
      const checked = el.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      if (checked && checked.offsetTop > el.clientHeight * 0.6) {
        checked.scrollIntoView({ block: "center" })
      } else {
        el.scrollTop = 0
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open, openSubId, phone])

  const { options, mode, model, thought, rest } = partitionConfigOptions(config)
  if (place === "mode") {
    return mode ? <ModePicker option={mode} agent={agent} onChange={onChange} disabled={disabled} compact={compact} /> : null
  }
  const usageActive = Boolean(
    usageContext &&
      usageContext.supported &&
      usageContext.device?.presence === "online" &&
      usageContext.agentId
  )
  if (loading && !options.length) {
    return (
      <span className="flex h-8 min-w-0 shrink items-center gap-1.5 truncate px-2 text-sm text-muted-foreground">
        <LoaderCircleIcon className="size-3 shrink-0 animate-spin" />
        <span className="min-w-0 truncate">{agent}</span>
      </span>
    )
  }
  if (!model && !thought && !rest.length) {
    return <span className="flex h-8 min-w-0 shrink items-center truncate px-2 text-sm text-muted-foreground">{agent}</span>
  }
  const summary = resolveConfigPickerSummary(config, agent, t("composer.defaultModel"))
  const name = summary.modelLabel
  const levelText = summary.levelText
  const tooltipText = levelText ? `${name} · ${levelText}` : name
  const ariaLabel = `${t("composer.model")}: ${name}${levelText ? `, ${levelText}` : ""}`

  const thoughtLevels = thought?.options ?? []
  const thoughtRawIndex = thoughtLevels.findIndex((o) => o.value === thought?.current)
  const shownThoughtIndex =
    hoverEffortIndex !== null
      ? Math.min(Math.max(0, thoughtLevels.length - 1), Math.max(0, hoverEffortIndex))
      : thoughtRawIndex
  const shownThoughtLabel =
    shownThoughtIndex >= 0
      ? (thoughtLevels[shownThoughtIndex]?.name ?? thought?.current ?? "")
      : thought?.current && thought.current !== "default"
        ? thought.current
        : ""
  const isHoveringOtherThought = hoverEffortIndex !== null && hoverEffortIndex !== thoughtRawIndex

  // Mobile drill-down target (model or any collapsed multi-choice `rest` option)
  const mobileSubOption =
    phone && openSubId
      ? openSubId === "__model__"
        ? model ?? null
        : rest.find((o) => o.id === openSubId) ?? null
      : null

  const renderCollapsedSubOption = (opt: ConfigOption, subKey: string, heading: string, currentSummary: string) => {
    const isSubOpen = openSubId === subKey
    const tip = opt.disabled_reason ?? currentSummary
    if (phone) {
      return (
        <button
          key={opt.id}
          type="button"
          disabled={opt.disabled}
          title={tip}
          data-slot="picker-sub-trigger"
          data-option-id={opt.id}
          onClick={() => navigateMobileSub(subKey)}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[18px] px-3 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/30 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
        >
          <span className="shrink-0 text-xs text-muted-foreground">{opt.name}</span>
          <span className="flex min-w-0 items-center gap-1 text-foreground">
            <span className="truncate font-medium">{currentSummary}</span>
            <ChevronRightIcon className="size-3.5 shrink-0 opacity-60" />
          </span>
        </button>
      )
    }
    return (
      <DropdownMenuSub
        key={opt.id}
        open={isSubOpen}
        onOpenChange={(next) => setOpenSubId(next ? subKey : isSubOpen ? null : openSubId)}
      >
        <DropdownMenuSubTrigger
          openOnHover={false}
          disabled={opt.disabled}
          title={tip}
          data-slot="picker-sub-trigger"
          data-option-id={opt.id}
          className="cursor-pointer gap-2 px-3 py-2 text-sm [&>svg:last-child]:ml-0.5 [&>svg:last-child]:size-3.5 [&>svg:last-child]:opacity-60"
        >
          <span className="shrink-0 text-xs text-muted-foreground">{opt.name}</span>
          <span className="ml-auto min-w-0 truncate text-right font-medium text-foreground">{currentSummary}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent
          anchor={menuCardEl ?? undefined}
          side="right"
          sideOffset={8}
          align="end"
          alignOffset={0}
          className="w-64 max-w-[calc(100vw-2rem)] overflow-hidden p-0"
        >
          <ScrollableSubmenuBody open={isSubOpen}>
            {opt.kind === "multi" ? (
              <MultiChoiceList option={opt} onChange={onChange} label={heading} />
            ) : (
              <Radio
                option={opt}
                onChange={onChange}
                label={heading}
                closeOnClick={false}
                onPicked={() => setOpenSubId(null)}
              />
            )}
          </ScrollableSubmenuBody>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    )
  }

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger
        render={
          <InputGroupButton
            size={compact ? "icon-sm" : "sm"}
            variant="ghost"
            disabled={disabled}
            data-compact={compact ? "true" : "false"}
            title={compact ? tooltipText : undefined}
            className={cn(
              TRIGGER,
              compact ? "size-8 shrink-0 p-0" : "shrink-0 whitespace-nowrap"
            )}
            aria-label={ariaLabel}
          />
        }
      >
        {compact ? (
          <SlidersHorizontalIcon className="size-4" />
        ) : (
          <>
            <span className="whitespace-nowrap">{name}</span>
            {levelText && <span className="whitespace-nowrap opacity-70">{levelText}</span>}
            <ChevronDownIcon className="size-3.5! shrink-0 opacity-60" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        ref={setMenuCardEl}
        align="start"
        side="top"
        className="w-72 max-w-[calc(100vw-1rem)] overflow-hidden p-0"
      >
        <div
          ref={menuContentRef}
          className="aa-picker-scroll max-h-[min(36rem,calc(var(--available-height)-12px))] overflow-x-hidden overflow-y-auto overscroll-contain p-1.5"
        >
          {mobileSubOption ? (
            <div
              key={`sub:${openSubId}`}
              data-slot="picker-mobile-subview"
              data-morph-dir={morphDir ?? undefined}
              className={morphDir === "forward" ? "aa-picker-view-forward" : undefined}
            >
              <button
                type="button"
                onClick={() => navigateMobileSub(null)}
                className="mb-1 flex w-full cursor-pointer items-center gap-1.5 rounded-[18px] px-2.5 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 focus-visible:outline-none"
              >
                <ChevronLeftIcon className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate">
                  {t("common.back")} ·{" "}
                  {openSubId === "__model__" ? `${agent} · ${t("composer.model")}` : mobileSubOption.name}
                </span>
              </button>
              <DropdownMenuSeparator />
              {mobileSubOption.kind === "multi" ? (
                <MultiChoiceList option={mobileSubOption} onChange={onChange} />
              ) : (
                <Radio
                  option={mobileSubOption}
                  onChange={onChange}
                  closeOnClick={false}
                  onPicked={() => {
                    if (!thought && !usageActive && rest.length === 0) {
                      handleOpenChange(false)
                    } else {
                      navigateMobileSub(null)
                    }
                  }}
                />
              )}
            </div>
          ) : (
            <div
              key="root"
              data-slot="picker-mobile-root"
              data-morph-dir={morphDir ?? undefined}
              className={morphDir === "back" ? "aa-picker-view-back" : undefined}
            >
              {/* Combined single-row Model trigger + Effort readout (Codex-style compact card) */}
              {(model || thought) && (
                <div data-slot="picker-model-effort" className="space-y-0.5">
                  <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
                    {model ? (
                      phone ? (
                          <button
                            type="button"
                            disabled={model.disabled}
                            title={model.disabled_reason ?? name}
                            onClick={() => navigateMobileSub("__model__")}
                            data-slot="picker-model-trigger"
                            className={cn(
                              "flex min-w-0 cursor-pointer items-center gap-1 rounded-full px-2 py-1.5 text-left text-sm font-medium text-foreground transition-colors hover:bg-accent/70 focus-visible:ring-[3px] focus-visible:ring-ring/30 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50",
                              thought ? "w-fit max-w-full" : "flex-1 justify-between"
                            )}
                          >
                            <span className="min-w-0 truncate">{name}</span>
                            <ChevronRightIcon className="size-3.5 shrink-0 opacity-60" />
                          </button>
                      ) : (
                        <DropdownMenuSub
                          open={openSubId === "__model__"}
                          onOpenChange={(next) =>
                            setOpenSubId(next ? "__model__" : openSubId === "__model__" ? null : openSubId)
                          }
                        >
                          <DropdownMenuSubTrigger
                            openOnHover={false}
                            disabled={model.disabled}
                            title={model.disabled_reason ?? name}
                            data-slot="picker-model-trigger"
                            className={cn(
                              "min-w-0 cursor-pointer gap-1 rounded-full px-2 py-1.5 text-sm font-medium text-foreground [&>svg:last-child]:size-3.5 [&>svg:last-child]:opacity-60",
                              thought
                                ? "w-fit max-w-full [&>svg:last-child]:ml-0"
                                : "flex-1 [&>svg:last-child]:ml-auto"
                            )}
                          >
                            <span className="min-w-0 truncate">{name}</span>
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent
                            anchor={menuCardEl ?? undefined}
                            side="right"
                            sideOffset={8}
                            align="end"
                            alignOffset={0}
                            className="w-64 max-w-[calc(100vw-2rem)] overflow-hidden p-0"
                          >
                            <ScrollableSubmenuBody open={openSubId === "__model__"}>
                              <Radio
                                option={model}
                                onChange={onChange}
                                label={`${agent} · ${t("composer.model")}`}
                                closeOnClick={!thought && !usageActive && rest.length === 0}
                                onPicked={() => {
                                  setOpenSubId(null)
                                }}
                              />
                            </ScrollableSubmenuBody>
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      )
                    ) : (
                      <span className="px-2 py-1 text-xs text-muted-foreground">{t("composer.thinking")}</span>
                    )}
                    {thought && (
                      <span
                        data-slot="picker-effort-readout"
                        className={cn(
                          "shrink-0 pr-1.5 text-xs tabular-nums transition-colors",
                          isHoveringOtherThought ? "text-muted-foreground" : "font-medium text-foreground"
                        )}
                      >
                        {shownThoughtLabel}
                      </span>
                    )}
                  </div>
                  {thought && (
                    <EffortSlider
                      option={thought}
                      label={t("composer.thinking")}
                      onChange={onChange}
                      hideHeader
                      onHoverIndexChange={setHoverEffortIndex}
                    />
                  )}
                </div>
              )}

              {usageContext && (
                <PickerUsageSection usageContext={usageContext} open={open} withSeparator={Boolean(model || thought)} />
              )}

              {rest.length > 0 && (
                <div data-slot="picker-rest">
                  {(model || thought || usageActive) && <DropdownMenuSeparator />}
                  {rest.map((o) => {
                    const sw = switchValues(o)
                    if (sw) {
                      return (
                        <DropdownMenuGroup key={o.id}>
                          <DropdownMenuCheckboxItem
                            checked={o.current === sw.on}
                            disabled={o.disabled}
                            onCheckedChange={(on) =>
                              onChange(o.id, o.kind === "toggle" ? Boolean(on) : on ? sw.on : sw.off)
                            }
                            title={o.disabled_reason ?? o.description}
                          >
                            {o.name}
                          </DropdownMenuCheckboxItem>
                        </DropdownMenuGroup>
                      )
                    }
                    if (o.kind === "multi") {
                      const selected = o.values ?? (o.current ? [o.current] : [])
                      const curText =
                        selected.length === 0
                          ? "—"
                          : selected.length === 1
                            ? o.options.find((x) => x.value === selected[0])?.name ?? selected[0]
                            : String(selected.length)
                      return renderCollapsedSubOption(o, o.id, o.name, curText)
                    }
                    const curOpt = o.options.find((x) => x.value === o.current)
                    return renderCollapsedSubOption(o, o.id, o.name, curOpt ? curOpt.name : o.current || "—")
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
