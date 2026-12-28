"use client"
import { useState, useEffect, useEffectEvent, type ReactNode } from "react"
import { Ellipsis, Search, X, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { useI18n } from "@/components/i18n-provider"
import { cn } from "@/lib/utils"
import { isImeComposing } from "@/lib/ui/ime"
import { nestedFileQuery, type EditSummary } from "@/lib/workbench/panel-files"
import { resolveDevicePath } from "@/lib/workbench/tree"
import type { SidePanelTunnelDevice } from "@/lib/plugins/slot-contracts"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"

export const panelRow =
  "flex items-center text-left hover:bg-card rounded-xl -mx-2.5 px-2.5 gap-3 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none"
export const quiet = "text-xs text-muted-foreground"
export const subtleButton = "gap-1 px-1.5 text-sm font-normal text-muted-foreground hover:text-foreground"
export function PanelAction({
  icon: Icon,
  title,
  onClick,
  on,
  disabled,
}: {
  icon: LucideIcon
  title: string
  onClick: () => void
  on?: boolean
  disabled?: boolean
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      disabled={disabled}
      aria-label={title}
      title={title}
      aria-pressed={on}
      className={cn("size-8 pointer-coarse:size-10 shrink-0", on && "bg-muted text-foreground")}
      onClick={onClick}
    >
      <Icon strokeWidth={1.7} className="size-[17px]" />
    </Button>
  )
}
export type MenuAction = [icon: LucideIcon, label: string, run: () => void, disabled?: boolean, hint?: string]
export function PanelMore({
  items,
  title,
  children,
}: {
  items: MenuAction[]
  title?: string
  children?: ReactNode
}) {
  const { t } = useI18n()
  const [open, set] = useState(false)
  return (
    <Popover open={open} onOpenChange={set}>
      <PopoverTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            className="pointer-coarse:size-10"
            aria-label={title ?? t("panel.more")}
          />
        }
      >
        <Ellipsis className="size-[18px]" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="gap-0.5 w-auto max-w-[min(88vw,22rem)] min-w-44 rounded-2xl p-1.5 max-h-(--available-height) overflow-y-auto"
      >
        {items.map(([I, label, fn, disabled, hint]) => (
          <Button
            key={label}
            title={hint}
            variant="ghost"
            size="sm"
            disabled={disabled}
            className={cn(
              "justify-start px-3 h-auto min-h-9 gap-2.5 text-left whitespace-normal font-normal rounded-xl",
              hint && "disabled:pointer-events-auto disabled:cursor-not-allowed"
            )}
            onClick={() => {
              set(false)
              fn()
            }}
          >
            <I className="size-4" strokeWidth={1.6} />
            {label}
          </Button>
        ))}
        {children}
      </PopoverContent>
    </Popover>
  )
}
export function PanelSection({
  title,
  extra,
  children,
}: {
  title: string
  extra?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="flex flex-col shrink-0">
      <div className="mb-2 gap-2 flex items-center justify-between min-h-8">
        <h3 className="font-medium text-base truncate">{title}</h3>
        {extra}
      </div>
      {children}
    </section>
  )
}
export function EditCounts({ edit }: { edit: EditSummary }) {
  return (
    <span className="ml-auto flex shrink-0 gap-2 font-mono text-xs tabular-nums">
      <span className="text-success">+{edit.additions}</span>
      <span className="text-destructive">−{edit.deletions}</span>
    </span>
  )
}
export function usePanelFind(active: boolean, open: () => void) {
  const start = useEffectEvent(open)
  useEffect(() => {
    if (!active) return
    const listen = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        isImeComposing(e) ||
        e.key !== "/" ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.repeat
      )
        return
      if (
        e.target instanceof Element &&
        e.target.closest(
          "input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=combobox],[role=menu]"
        )
      )
        return
      if (
        document.querySelector("[role=dialog][aria-modal=true]") &&
        !(e.target instanceof Element && e.target.closest("[role=dialog]"))
      )
        return
      e.preventDefault()
      start()
    }
    window.addEventListener("keydown", listen)
    return () => window.removeEventListener("keydown", listen)
  }, [active])
}
export function PanelSearch({
  hint,
  query,
  change,
  close,
  submit,
}: {
  hint: string
  query: string
  change: (s: string) => void
  close: () => void
  submit: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex relative items-center w-full text-muted-foreground shrink-0">
      <Search className="size-[17px] absolute left-4 pointer-events-none" strokeWidth={1.7} />
      <Input
        className="w-full h-11 pl-10 pr-12 bg-card border-transparent text-foreground focus-visible:ring-1 focus-visible:ring-border pointer-coarse:text-base"
        aria-label={hint}
        placeholder={hint}
        value={query}
        autoFocus
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) {
            e.stopPropagation()
            return
          }
          if (e.key === "Escape" || e.key === "Enter") {
            e.preventDefault()
            e.stopPropagation()
            if (e.key === "Escape") close()
            else submit()
          }
        }}
      />
      <div className="absolute right-1.5 flex items-center">
        <PanelAction icon={X} title={t("panel.closeSearch")} onClick={close} />
      </div>
    </div>
  )
}

export function useFileMatches(
  manager: DeviceTunnelManager | null,
  device: SidePanelTunnelDevice | null,
  root: string,
  query: string,
  active: boolean
) {
  const q = query.trim()
  const key = JSON.stringify([device?.id, root, q])
  const [result, set] = useState<{ key: string; paths: string[]; truncated?: boolean; failed?: boolean }>()
  const enabled = !!(active && q && device?.presence === "online" && manager)
  useEffect(() => {
    if (!enabled || !manager || !device) return
    let live = true
    const search = async () => {
      try {
        let data = await manager.searchFiles(device, root, q)
        if (!live) return
        const fallback = !data.entries.length && nestedFileQuery(root, q)
        if (fallback) data = await manager.searchFiles(device, fallback.folder, fallback.name)
        if (!live) return
        const paths = data.entries
          .filter((e) => !e.is_dir)
          .map((e) => (fallback ? resolveDevicePath(e.path, fallback.folder) : e.path))
        set({ key, paths, truncated: data.truncated })
      } catch {
        if (live) set({ key, paths: [], failed: true })
      }
    }
    const timer = setTimeout(() => void search(), 220)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [enabled, key, device, manager, q, root])
  const current = enabled && result?.key === key ? result : null
  return {
    paths: current?.paths ?? [],
    loading: enabled && !current,
    failed: current?.failed,
    truncated: current?.truncated,
  }
}
