"use client"
import { useMemo, useState, type RefObject } from "react"
import { ChevronRight, Folder } from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { useFixedWindowRange } from "@/components/ui/virtual-list"
import { FileTypeIcon } from "@/components/workbench/panel-file-header"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import { devicePathBaseName, devicePathDirName } from "@/lib/workbench/tree"
import { fileRows, type Change, type Source } from "@/lib/workbench/change-files"
import { Counts, sourceKeys, useChangeActions, type FileActions } from "./file-actions"

function Match({ text, query }: { text: string; query: string }) {
  const index = query ? text.toLowerCase().indexOf(query) : -1
  if (index < 0) return text
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded bg-secondary font-semibold text-foreground">
        {text.slice(index, index + query.length)}
      </mark>
      {text.slice(index + query.length)}
    </>
  )
}

const badges = {
  modified: ["M", "panel.modified"],
  added: ["A", "changes.added"],
  deleted: ["D", "changes.deleted"],
  renamed: ["R", "changes.renamed"],
  binary: ["B", "changes.binary"],
  new: ["U", "panel.untracked"],
  conflict: ["!", "panel.conflicted"],
} as const

type Row = ReturnType<typeof fileRows>[number] | { kind: "group"; id: Source; count: number }
export function ChangeList({
  groups,
  query,
  tree,
  rail,
  selected,
  choose,
  container,
  device,
  onOpenPath,
}: FileActions & {
  groups: Map<Source, Change[]>
  query: string
  tree: boolean
  rail: boolean
  selected?: string
  choose: (file: Change) => void
  container: RefObject<HTMLDivElement | null>
}) {
  const { t } = useI18n()
  const actions = useChangeActions({ device, onOpenPath })
  const [folded, setFolded] = useState(new Set<string>())
  const toggle = (key: string) =>
    setFolded((old) => {
      const next = new Set(old)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const nested = tree && !query && !rail
  const rows = useMemo(() => {
    const result: Row[] = []
    for (const [source, files] of groups) {
      if (source !== "chat") result.push({ kind: "group", id: source, count: files.length })
      if (query || !folded.has(source)) {
        for (const item of fileRows(files, nested, folded)) result.push(item)
      }
    }
    return result
  }, [groups, nested, query, folded])
  const mobile = useIsMobile()
  const height = rail ? 32 : mobile ? 44 : 36
  const win = useFixedWindowRange({
    containerRef: container,
    count: rows.length,
    rowHeight: height,
    threshold: 100,
    overscan: 16,
  })
  const visible = rows.slice(win.startIndex, win.endIndex)
  return (
    <div
      className={cn("shrink-0", rail ? "px-2" : "px-3")}
      style={{ paddingTop: win.topSpacerPx, paddingBottom: win.bottomSpacerPx + 20 }}
    >
      {visible.map((row, index) => {
        const { id } = row
        const expanded = !!query || !folded.has(id)
        if (row.kind !== "file") {
          const group = row.kind === "group"
          return (
            <button
              type="button"
              key={id}
              aria-expanded={expanded}
              disabled={group && !!query}
              onClick={() => toggle(id)}
              className={cn(
                "flex w-full min-w-0 items-center gap-2 rounded-xl text-sm hover:bg-card disabled:hover:bg-transparent",
                group && "font-medium",
                group && index > 0 && !win.virtualized && (rail ? "mt-3" : "mt-4 max-md:mt-2")
              )}
              style={{ height, paddingLeft: group ? 6 : 8 + Math.min(row.depth, 6) * 18 }}
            >
              <ChevronRight
                strokeWidth={1.8}
                className={cn("size-4 shrink-0 text-muted-foreground", expanded && "rotate-90")}
              />
              {group ? (
                <>
                  {t(sourceKeys[row.id])}
                  <span className="text-xs font-normal text-muted-foreground tabular-nums">{row.count}</span>
                </>
              ) : (
                <>
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{row.name}</span>
                </>
              )}
            </button>
          )
        }
        const { file } = row
        const active = id === selected
        const name = devicePathBaseName(file.path)
        const parent = devicePathDirName(file.path)
        const [mark, label] =
          badges[file.source === "new" || file.source === "conflict" ? file.source : file.status]
        const { menu, context } = actions(file)
        const depth = Math.min(row.depth, 6)
        return (
          <div
            key={id}
            className={cn(
              "group/entry relative flex min-w-0 items-center rounded-xl hover:bg-card",
              active && "bg-card"
            )}
            onContextMenu={context}
          >
            {Array.from({ length: depth }, (_, i) => (
              <span
                key={i}
                className="absolute inset-y-0 border-l border-border/70"
                style={{ left: 16 + i * 18 }}
              />
            ))}
            <button
              type="button"
              onClick={() => choose(file)}
              aria-current={active ? "true" : undefined}
              title={file.path}
              className={cn("flex min-w-0 flex-1 items-center gap-2.5 pr-2 text-left text-sm", rail && "gap-2")}
              style={{ height, paddingLeft: 10 + depth * 18 }}
            >
              {file.path.endsWith("/") ? (
                <Folder className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <FileTypeIcon path={file.path} className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="flex min-w-0 flex-1 items-baseline gap-2 whitespace-nowrap">
                <span
                  className={cn(
                    "max-w-full shrink-0 truncate",
                    active && "font-medium",
                    file.status === "deleted" && "text-muted-foreground line-through"
                  )}
                >
                  <Match text={name} query={query.split("/").at(-1) ?? ""} />
                </span>
                {!nested && !rail && parent && (
                  <span className="truncate text-xs text-muted-foreground">
                    <Match
                      text={parent}
                      query={query.includes("/") ? query.slice(0, query.lastIndexOf("/")) : query}
                    />
                  </span>
                )}
              </span>
              {!rail && file.lines.length > 0 && !file.partial && <Counts grid file={file} />}
              <span
                title={t(label)}
                aria-label={t(label)}
                className={cn(
                  "w-5 shrink-0 text-center font-mono text-xs font-medium text-muted-foreground [@media(hover:hover)]:group-hover/entry:opacity-0",
                  mark === "D" && "text-destructive",
                  (mark === "A" || mark === "U") && "text-success",
                  mark === "!" && "text-warning"
                )}
              >
                {mark}
              </span>
            </button>
            <div className="pointer-events-none absolute right-0 rounded-full bg-card text-muted-foreground opacity-0 group-hover/entry:pointer-events-auto group-hover/entry:opacity-100 group-focus-within/entry:pointer-events-auto group-focus-within/entry:opacity-100 has-[[data-popup-open]]:pointer-events-auto has-[[data-popup-open]]:opacity-100 pointer-coarse:hidden">
              {menu()}
            </div>
          </div>
        )
      })}
    </div>
  )
}
