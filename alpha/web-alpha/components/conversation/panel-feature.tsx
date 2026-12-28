"use client"
import { ArrowUpRight, FileCode, Globe } from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { devicePathBaseName } from "@/lib/workbench/tree"
import { shortPath } from "@/lib/workbench/panel-files"
import { cn } from "@/lib/utils"

export interface PageInfo {
  title: string
  cover?: string
}
export function PanelFeature({
  path,
  cwd,
  open,
  compact = false,
  info,
  ready = !compact || !!info,
}: {
  path: string
  cwd?: string
  open: () => void
  compact?: boolean
  info?: PageInfo
  ready?: boolean
}) {
  const { t } = useI18n()
  const title = info?.title || devicePathBaseName(path)
  return (
    <button
      type="button"
      onClick={open}
      className={cn(
        "group relative flex shrink-0 items-center bg-card overflow-hidden rounded-2xl text-left hover:bg-secondary gap-3",
        compact ? "h-[76px] px-3 mb-1.5" : "pl-5",
        !compact && (info?.cover ? "h-36" : "py-5")
      )}
    >
      {compact && !info?.cover && <Globe className="size-5 text-muted-foreground shrink-0" />}
      {info?.cover && (
        <span
          aria-hidden
          className={cn(
            "shrink-0 rounded-xl bg-center bg-cover",
            compact
              ? "size-13"
              : "absolute right-0 inset-y-0 w-2/5 [mask-image:linear-gradient(to_right,transparent,currentColor_32%)]"
          )}
          style={{ backgroundImage: "url(" + info.cover + ")" }}
        />
      )}
      <span
        className={cn("flex flex-col min-w-0 gap-1.5 z-10", !compact && (info?.cover ? "w-3/5" : "pr-4"))}
      >
        <span className={cn("flex items-center gap-1 font-medium", !compact && "text-lg tracking-tight")}>
          <span className="truncate">{title}</span>
          {!compact && <ArrowUpRight strokeWidth={1.6} className="size-4 shrink-0 opacity-65" />}
        </span>
        <span className={cn("text-muted-foreground truncate", compact ? "text-xs" : "text-sm")}>
          {shortPath(path, cwd)}
        </span>
        {!compact && (
          <span className="mt-3 flex items-center gap-1.5 text-muted-foreground text-xs">
            {ready ? (
              <>
                <Globe className="size-4" />
                {t("panel.openPreview")}
              </>
            ) : (
              <>
                <FileCode className="size-4" />
                {t("panel.localPage")}
              </>
            )}
          </span>
        )}
      </span>
      {compact && (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-muted-foreground">
          {t(ready ? "panel.rendered" : "panel.openItem")}
          <ArrowUpRight className="size-4" />
        </span>
      )}
    </button>
  )
}
