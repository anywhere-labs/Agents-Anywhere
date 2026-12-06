"use client"

// The agent's session options in the composer's bottom row (after Effi Cloud's config.tsx): a model chip ("Opus 5.5 ·
// High ⌄") whose menu lists the models, the thinking levels and any other option; and the permission mode as its own
// chip — an icon for how much the agent may do unasked (amber when it asks nothing) and the mode's name. Each choice
// goes through set_config (before the conversation exists: kept and passed to create).
import type * as React from "react"
import { useRef, useState } from "react"
import {
  ChevronDownIcon,
  ClipboardListIcon,
  EyeIcon,
  LoaderCircleIcon,
  LockIcon,
  ShieldAlertIcon,
  ShieldIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { InputGroupButton } from "@/components/ui/input-group"
import type { SelectionValue } from "@/lib/aap/web-client"
import type { ConfigOption } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type Choice = ConfigOption["options"][number]

export const isModeOption = (o: ConfigOption) =>
  o.category === "mode" ||
  o.category === "permission" ||
  (!o.category && (o.id === "mode" || o.id === "permission"))
export const isModelOption = (o: ConfigOption) => o.category === "model" || (!o.category && o.id === "model")
export const isThoughtOption = (o: ConfigOption) =>
  o.category === "thought_level" || o.category === "effort" || (!o.category && /^(effort|reasoning_effort|thought_level)$/.test(o.id))

const ON = /^(true|on|enabled?)$/i
const OFF = /^(false|off|disabled?)$/i
function switchValues(o: ConfigOption) {
  if (o.options.length !== 2) return null
  const on = o.options.find((x) => ON.test(x.value) || ON.test(x.name))
  const off = o.options.find((x) => OFF.test(x.value) || OFF.test(x.name))
  return on && off && on !== off ? { on: on.value, off: off.value } : null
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

/** How much a permission mode lets the agent do unasked, guessed from its value (Claude Code, Codex, Antigravity). */
export function modeLevel(value: string): Level {
  const v = value.toLowerCase()
  if (/bypass|full|yolo|danger|never|turbo/.test(v)) return "all"
  if (/plan/.test(v)) return "plan"
  if (/read|review/.test(v)) return "read"
  if (/accept|auto|edit|write|agent/.test(v)) return "auto"
  return "ask"
}

function ModePicker({
  option,
  agent,
  onChange,
  disabled,
}: {
  option: ConfigOption
  agent: string
  onChange: (id: string, value: SelectionValue) => void
  disabled?: boolean
}) {
  const { t } = useI18n()
  const cur = option.options.find((x) => x.value === option.current) ?? { value: option.current, name: option.current }
  const level = modeLevel(cur.value)
  const isDisabled = disabled || option.disabled
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <InputGroupButton
            size="sm"
            variant="ghost"
            disabled={isDisabled}
            title={option.disabled_reason}
            aria-label={`${option.name}: ${cur.name}`}
            className={cn(TRIGGER, "shrink-0 [&_svg]:size-[15px]", level === "all" && "text-warning hover:text-warning")}
          />
        }
      >
        {LEVEL_ICON[level]}
        <span className="max-w-28 truncate max-sm:sr-only">{cur.name}</span>
        <ChevronDownIcon className="size-3.5! shrink-0 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-72">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t("composer.permissions", { agent })}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={option.current}
            onValueChange={(v) => v !== option.current && onChange(option.id, String(v))}
          >
            {option.options.map((o) => (
              <DropdownMenuRadioItem key={o.value} value={o.value} closeOnClick className="items-start py-2">
                <span
                  className={cn("mt-0.5 flex [&_svg]:size-4", modeLevel(o.value) === "all" && "text-warning")}
                >
                  {LEVEL_ICON[modeLevel(o.value)]}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span>{o.name}</span>
                  {o.description && (
                    <span className="text-xs whitespace-normal text-muted-foreground">{o.description}</span>
                  )}
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const modelName = (c: Choice) => c.name.replace(/\s*\((recommended|latest)\)\s*$/i, "")

function Radio({
  option,
  onChange,
  label,
}: {
  option: ConfigOption
  onChange: (id: string, value: SelectionValue) => void
  label?: string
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
        onValueChange={(v) => v !== option.current && onChange(option.id, String(v))}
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
                closeOnClick
                title={option.disabled_reason ?? o.description}
              >
                <span className="min-w-0 truncate">{modelName(o)}</span>
              </DropdownMenuRadioItem>
            ))}
          </div>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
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
}: {
  option: ConfigOption
  label: string
  onChange: (id: string, value: SelectionValue) => void
}) {
  const levels = option.options
  const trackRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const last = Math.max(0, levels.length - 1)
  const index = Math.max(
    0,
    levels.findIndex((o) => o.value === option.current)
  )
  const ratio = last === 0 ? 0 : index / last
  const shown = Math.min(last, Math.max(0, hover ?? index))
  // The thumb's centre travels between the two concentric end positions.
  const position = `calc(${EDGE}px + ${ratio} * (100% - ${EDGE * 2}px))`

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
    <div className="px-2 pt-1 pb-2">
      <div className="relative flex h-6 items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span
          className={cn(
            "absolute left-1/2 -translate-x-1/2",
            shown === index ? "font-medium text-foreground" : "text-muted-foreground"
          )}
        >
          {levels[shown]?.name ?? option.current}
        </span>
        <span className="max-w-24 truncate text-muted-foreground">{levels[last]?.name}</span>
      </div>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={option.disabled ? -1 : 0}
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
          if (!option.disabled) setHover(nearest(event.clientX))
        }}
        onMouseLeave={() => setHover(null)}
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
export function ConfigPickers({
  config,
  agent,
  onChange,
  disabled,
  loading,
  place,
}: {
  config?: ConfigOption[]
  agent: string
  onChange: (configId: string, value: SelectionValue) => void
  disabled?: boolean
  loading?: boolean
  place: "model" | "mode"
}) {
  const { t } = useI18n()
  const options = config ?? []
  const mode = options.find(isModeOption)
  const model = options.find(isModelOption)
  const thought = options.find((o) => o !== model && o !== mode && isThoughtOption(o))
  const rest = options.filter((o) => o !== mode && o !== model && o !== thought)
  if (place === "mode") {
    return mode ? <ModePicker option={mode} agent={agent} onChange={onChange} disabled={disabled} /> : null
  }
  if (loading && !options.length) {
    return (
      <span className="flex h-8 items-center gap-1.5 px-2 text-sm text-muted-foreground">
        <LoaderCircleIcon className="size-3 animate-spin" />
        {agent}
      </span>
    )
  }
  if (!model && !thought && !rest.length) {
    return <span className="flex h-8 items-center px-2 text-sm text-muted-foreground">{agent}</span>
  }
  const cur = model?.options.find((x) => x.value === model.current)
  const name = model ? (cur ? modelName(cur) : model.current || t("composer.defaultModel")) : agent
  const level = thought?.options.find((x) => x.value === thought.current)
  const levelText = level && level.value !== "default" ? level.name : null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <InputGroupButton
            size="sm"
            variant="ghost"
            disabled={disabled}
            className={cn(TRIGGER, "max-w-56")}
            aria-label={`${t("composer.model")}: ${name}${levelText ? `, ${levelText}` : ""}`}
          />
        }
      >
        <span className="truncate">{name}</span>
        {levelText && <span className="shrink-0 opacity-70">{levelText}</span>}
        <ChevronDownIcon className="size-3.5! shrink-0 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-h-[min(34rem,var(--available-height))] w-72">
        {model && <Radio option={model} onChange={onChange} label={`${agent} · ${t("composer.model")}`} />}
        {thought && (
          <>
            {model && <DropdownMenuSeparator />}
            <EffortSlider option={thought} label={t("composer.thinking")} onChange={onChange} />
          </>
        )}
        {rest.length > 0 && (model || thought) && <DropdownMenuSeparator />}
        {rest.map((o) => {
          if (o.kind === "multi") {
            const selected = new Set(o.values ?? (o.current ? [o.current] : []))
            return (
              <DropdownMenuGroup key={o.id}>
                <DropdownMenuLabel>{o.name}</DropdownMenuLabel>
                {o.options.map((opt) => (
                  <DropdownMenuCheckboxItem
                    key={opt.value}
                    checked={selected.has(opt.value)}
                    disabled={o.disabled}
                    title={o.disabled_reason ?? opt.description}
                    onCheckedChange={(checked) => {
                      const next = new Set(selected)
                      if (checked) next.add(opt.value)
                      else next.delete(opt.value)
                      onChange(o.id, [...next])
                    }}
                  >
                    {opt.name}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuGroup>
            )
          }
          const sw = switchValues(o)
          if (sw) {
            return (
              <DropdownMenuGroup key={o.id}>
                <DropdownMenuCheckboxItem
                  checked={o.current === sw.on}
                  disabled={o.disabled}
                  onCheckedChange={(on) => onChange(o.id, o.kind === "toggle" ? Boolean(on) : on ? sw.on : sw.off)}
                  title={o.disabled_reason ?? o.description}
                >
                  {o.name}
                </DropdownMenuCheckboxItem>
              </DropdownMenuGroup>
            )
          }
          return <Radio key={o.id} option={o} onChange={onChange} label={o.name} />
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
