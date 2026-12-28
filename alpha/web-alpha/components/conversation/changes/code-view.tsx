"use client"

import {
  Children,
  cloneElement,
  isValidElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { ArrowDown, ArrowUp, ArrowUpRight, Copy, Ellipsis, X } from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { useFixedWindowRange } from "@/components/ui/virtual-list"
import { PanelAction } from "@/components/workbench/panel-controls"
import { HIGHLIGHT_MAX_LINES, useHighlightedDiff } from "@/hooks/use-highlighted-diff"
import { cn } from "@/lib/utils"
import { languageForPath } from "@/lib/workbench/file-lang"
import { PREVIEW_HIGHLIGHT_MAX_CHARS, PREVIEW_HIGHLIGHT_MAX_LINE_LENGTH } from "@/lib/workbench/file-preview-utils"
import { isFresh, type Change } from "@/lib/workbench/change-files"
import { codeRows, type CodeLine } from "@/lib/workbench/change-lines"
import { useCopyText, type FileActions } from "./file-actions"

const lineHeight = 24
export const virtualThreshold = 150
const sideLabels = {
  work: ["changes.indexTitle", "changes.workspace"],
  staged: ["HEAD", "changes.indexTitle"],
  chat: ["changes.before", "changes.after"],
} as const

function language(file: Change) {
  if (file.lines.length > HIGHLIGHT_MAX_LINES) return ""
  let total = 0
  for (const { text } of file.lines) {
    total += text.length
    if (text.length > PREVIEW_HIGHLIGHT_MAX_LINE_LENGTH || total > PREVIEW_HIGHLIGHT_MAX_CHARS) return ""
  }
  return languageForPath(file.path, "")
}

// Apply word backgrounds inside Shiki's original spans so the two theme colours survive.
function highlighted(node: ReactNode, line: CodeLine) {
  const ranges = line.ranges
  if (!ranges?.length) return node
  let position = 0
  return Children.map(node, (token) => {
    const span = isValidElement<{ children: string }>(token) ? token : null
    const value = span ? span.props.children : token
    if (typeof value !== "string") return token
    const start = position
    position += value.length
    const parts: ReactNode[] = []
    let cursor = 0
    for (const [from, to] of ranges) {
      if (from >= position) break
      if (to <= start) continue
      const x = Math.max(0, from - start),
        y = Math.min(value.length, to - start)
      parts.push(
        value.slice(cursor, x),
        <span key={from} className={line.kind === "add" ? "bg-success/15" : "bg-destructive/15"}>
          {value.slice(x, y)}
        </span>
      )
      cursor = y
    }
    if (!parts.length) return token
    parts.push(value.slice(cursor))
    return span ? cloneElement(span, {}, parts) : parts
  })
}

type Selection = { line: CodeLine; side?: "old" | "now" }
function currentLine(selection: Selection, source: Change["source"]) {
  if (selection.side === "old" || selection.line.kind === "del") return
  return source === "work" || source === "new" ? selection.line.now : undefined
}

export function FileFooter({ children }: { children: ReactNode }) {
  return (
    <footer className="flex h-12 shrink-0 items-center justify-between gap-1 border-t border-border/65 bg-background px-3 text-muted-foreground pointer-coarse:h-14 @max-[380px]/panel:px-1">
      {children}
    </footer>
  )
}

function SelectionFooter({
  selection,
  file,
  onOpenPath,
  clear,
}: {
  selection: Selection
  file: Change
  onOpenPath: FileActions["onOpenPath"]
  clear: () => void
}) {
  const { t } = useI18n()
  const copy = useCopyText()
  const line = currentLine(selection, file.source)
  const number = selection.side === "old" ? selection.line.old : (selection.line.now ?? selection.line.old)
  return (
    <FileFooter>
      <div className="flex min-w-0 items-center gap-1">
        <PanelAction title={t("changes.clear")} icon={X} onClick={clear} />
        <span className="truncate text-xs tabular-nums">
          {number ? t("changes.line", { line: number }) : t("changes.picked")}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t("common.copy")}
          onClick={() => void copy(selection.line.text)}
        >
          <Copy />
          <span className="@max-[350px]/panel:hidden">{t("common.copy")}</span>
        </Button>
        {!!line && onOpenPath && (
          <Button type="button" size="sm" onClick={() => onOpenPath(file.fullPath, line)}>
            {t("changes.show")}
            <ArrowUpRight />
          </Button>
        )}
      </div>
    </FileFooter>
  )
}

export function CodeView({
  file,
  split,
  wrap,
  compact,
  onOpenPath,
  navigation,
}: {
  file: Change
  split: boolean
  wrap: boolean
  compact: boolean
  onOpenPath: FileActions["onOpenPath"]
  navigation: ReactNode
}) {
  const { t } = useI18n()
  const fresh = isFresh(file)
  const { rows, starts } = useMemo(() => codeRows(file.lines, split, fresh), [file.lines, split, fresh])
  const lang = useMemo(() => language(file), [file])
  const tokens = useHighlightedDiff(file.lines, lang)
  const body = useRef<HTMLDivElement>(null)
  const win = useFixedWindowRange({
    containerRef: body,
    count: rows.length,
    rowHeight: lineHeight,
    threshold: virtualThreshold,
    overscan: 24,
  })
  const [mark, setMark] = useState<Selection>()
  const [position, setPosition] = useState(0)
  const point = Math.max(0, Math.min(position, starts.length - 1))
  const [jump, setJump] = useState(false)
  const canWrap = wrap && !win.virtualized
  const labels = sideLabels[file.source as keyof typeof sideLabels]
  const anchor = useRef(0)
  // The same line index can refer to a different line number after a refresh.
  const selection = useMemo(() => {
    if (!mark) return
    const row = rows.find(({ left, right }) => left?.index === mark.line.index || right?.index === mark.line.index)
    const next = row?.left?.index === mark.line.index ? row.left : row?.right
    if (
      next &&
      next.text === mark.line.text &&
      next.kind === mark.line.kind &&
      next.old === mark.line.old &&
      next.now === mark.line.now
    )
      return mark
  }, [rows, mark])

  function scrollToRow(index: number) {
    const root = body.current
    if (!root) return
    const el = root.querySelector<HTMLElement>('[data-diff-row="' + index + '"]')
    root.scrollTop = el ? el.offsetTop : index * lineHeight
  }
  // Use the first visible source line, not the display row number, across layout changes.
  useLayoutEffect(() => {
    if (!anchor.current) return
    const index = rows.findIndex(
      (row) => row.left?.index === anchor.current || row.right?.index === anchor.current
    )
    if (index >= 0) scrollToRow(index)
  }, [rows, compact, canWrap])
  function onScroll() {
    const root = body.current
    if (!root) return
    let index = Math.floor(root.scrollTop / lineHeight)
    if (!win.virtualized) {
      for (const el of root.querySelectorAll<HTMLElement>("[data-diff-row]")) {
        if (el.offsetTop + el.offsetHeight > root.scrollTop) {
          index = Number(el.dataset.diffRow)
          break
        }
      }
    }
    const row = rows[index]
    if (!row) return
    anchor.current =
      row.right?.index ?? row.left?.index ?? rows[index + 1]?.left?.index ?? rows[index + 1]?.right?.index ?? 0
    // Programmatic jumps may hit the scroll limit before the final block reaches the top.
    if (!jump) setPosition(row.block)
  }
  function navigate(delta: number) {
    const next = (point + delta + starts.length) % starts.length
    setJump(true)
    setPosition(next)
    scrollToRow(starts[next])
  }
  function cell(line?: CodeLine, side?: "old" | "now", focus = false) {
    if (!line) return <div className="bg-card/75" />
    const add = line.kind === "add",
      del = line.kind === "del"
    const single = !!side || compact || fresh
    const selected =
      selection?.line.index === line.index &&
      (side === undefined || side === (selection.side ?? (del ? "old" : "now")))
    const num = side ? line[side] : (line.now ?? line.old)
    const aria = num ? t("changes.pick", { line: num }) : t("changes.pickText")
    return (
      <div
        className={cn(
          "flex min-w-0 items-start font-mono leading-6",
          compact ? "text-xs leading-6" : "text-sm",
          !canWrap && "h-6",
          side === "now" && "border-l border-border/80",
          add && !fresh && "bg-success/10",
          del && "bg-destructive/10",
          selected && "bg-foreground/10 ring-1 ring-foreground/35 ring-inset",
          focus && (add || del) && "shadow-[inset_2px_0_var(--foreground)]"
        )}
      >
        <button
          type="button"
          data-line-number={num}
          aria-label={aria}
          aria-pressed={selected}
          onClick={() => setMark(selected ? undefined : { line, side })}
          className={cn(
            "inline-flex h-6 shrink-0 items-center text-right text-xs text-muted-foreground tabular-nums select-none hover:bg-foreground/10",
            add && !fresh && "text-success",
            del && "text-destructive",
            fresh && "border-l-2 border-success/50"
          )}
        >
          {single ? (
            <span className="min-w-9">{num}</span>
          ) : (
            <>
              <span className="min-w-8">{line.old}</span>
              <span className="min-w-8">{line.now}</span>
            </>
          )}
          <span className={cn("w-7 text-center font-medium", compact && "w-6")}>
            {!fresh && (add ? "+" : del ? "−" : "")}
          </span>
        </button>
        <span
          className={cn(
            "min-w-0 pr-2",
            canWrap ? "wrap-anywhere whitespace-pre-wrap" : "whitespace-pre",
            split && !canWrap && "overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
          )}
        >
          {highlighted(tokens[line.index], line)}
        </span>
      </div>
    )
  }
  return (
    <>
      {split && labels && (
        <div className="grid shrink-0 grid-cols-2 overflow-hidden [scrollbar-gutter:stable] text-xs font-medium text-muted-foreground">
          {labels.map((key) => (
            <span key={key} className="border-border/80 px-5 py-2 last:border-l">
              {key === "HEAD" ? key : t(key)}
            </span>
          ))}
        </div>
      )}
      <div
        ref={body}
        onScroll={onScroll}
        onWheel={() => setJump(false)}
        onTouchStart={() => setJump(false)}
        onPointerDown={() => setJump(false)}
        className={cn(
          "relative min-h-0 flex-1 overflow-auto overscroll-contain pb-4",
          split && "[scrollbar-gutter:stable]"
        )}
        data-slot="diff-code"
      >
        <div className={cn(!split && !canWrap && "min-w-full w-max")}>
          <div style={{ height: win.topSpacerPx }} />
          {rows.slice(win.startIndex, win.endIndex).map(({ left, right, block, gap }, offset) => {
            const index = win.startIndex + offset
            const focus = jump && block === point
            return (
              <div
                key={index}
                data-diff-row={index}
                className={cn(split && gap === undefined && "grid w-full grid-cols-2")}
              >
                {gap !== undefined ? (
                  <div className="flex h-6 items-center gap-2 bg-card/90 text-xs text-muted-foreground select-none">
                    <span className={cn("flex w-20 justify-center", (split || compact) && "w-14")}>
                      <Ellipsis className="size-4" />
                    </span>
                    {gap ? t(gap === 1 ? "changes.skip" : "changes.gap", { count: gap }) : t("changes.record")}
                  </div>
                ) : split ? (
                  <>
                    {cell(left, "old", focus)}
                    {cell(right, "now", focus)}
                  </>
                ) : (
                  cell(left ?? right, undefined, focus)
                )}
              </div>
            )
          })}
          <div style={{ height: win.bottomSpacerPx }} />
        </div>
      </div>
      {selection ? (
        <SelectionFooter
          selection={selection}
          file={file}
          onOpenPath={onOpenPath}
          clear={() => setMark(undefined)}
        />
      ) : (
        <FileFooter>
          {navigation}
          {starts.length > 1 ? (
            <div className="flex items-center gap-1">
              <PanelAction icon={ArrowUp} title={t("changes.previous")} onClick={() => navigate(-1)} />
              <span className="text-xs whitespace-nowrap tabular-nums">
                {t("changes.hunk")} <span className="text-foreground">{point + 1}</span> / {starts.length}
              </span>
              <PanelAction icon={ArrowDown} title={t("changes.next")} onClick={() => navigate(1)} />
            </div>
          ) : file.source === "new" ? (
            <span className="pr-2 text-xs">{t("changes.lines", { count: file.additions })}</span>
          ) : null}
        </FileFooter>
      )}
    </>
  )
}
