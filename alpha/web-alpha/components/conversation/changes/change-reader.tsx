"use client"
import { useState } from "react"
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  MessageSquareText,
  AlignLeft,
  FilePlus2,
} from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { PanelAction } from "@/components/workbench/panel-controls"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { cn } from "@/lib/utils"
import { isFresh, type Change } from "@/lib/workbench/change-files"
import { devicePathBaseName, devicePathDirName } from "@/lib/workbench/tree"
import { Counts, sourceKeys, useChangeActions, type FileActions } from "./file-actions"
import { CodeView, FileFooter, virtualThreshold } from "./code-view"
import { Untracked } from "./untracked"

const descriptions = {
  chat: [MessageSquareText, "changes.tools"],
  staged: [GitCommitHorizontal, "changes.head"],
  work: [GitBranch, "changes.index"],
  new: [FilePlus2, "changes.untrackedHint"],
  conflict: [GitBranch, "changes.conflictHint"],
} as const

function FileTitle({ file, links, select }: { file: Change; links: Change[]; select: (file: Change) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const dir = devicePathDirName(file.path)
  const title = (
    <>
      <span className="flex max-w-full items-center gap-1 font-medium">
        <span className="truncate">{devicePathBaseName(file.path)}</span>
        {links.length > 1 && <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />}
      </span>
      <span className="max-w-full truncate text-xs text-muted-foreground">
        {t(sourceKeys[file.source])}
        {dir && " · " + dir}
      </span>
    </>
  )
  const style = "flex min-w-0 flex-col gap-0.5 rounded-xl px-1.5 py-1 text-left"
  if (links.length < 2)
    return (
      <div className={style} title={file.path}>
        {title}
      </div>
    )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(style, "hover:bg-card")}
            title={file.path}
            aria-label={t("changes.compare")}
          />
        }
      >
        {title}
      </PopoverTrigger>
      <PopoverContent className="w-[min(298px,90vw)] gap-0.5 rounded-2xl p-1.5" align="start" sideOffset={7}>
        <div className="px-3 pt-2.5 pb-1.5 text-xs text-muted-foreground">{t("changes.comparison")}</div>
        {links.map((f) => {
          const [Icon, hint] = descriptions[f.source]
          return (
            <button
              type="button"
              key={f.id}
              className={cn(
                "flex items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-card",
                file.id === f.id && "bg-card"
              )}
              aria-pressed={file.id === f.id}
              onClick={() => {
                setOpen(false)
                select(f)
              }}
            >
              <Icon className="size-4 shrink-0" />
              <span className="flex-1">
                {t(sourceKeys[f.source])}
                <span className="mt-0.5 block text-xs text-muted-foreground">{t(hint)}</span>
              </span>
              {!f.partial && <Counts file={f} />}
              {file.id === f.id ? <Check className="size-4" /> : <span className="size-4" />}
            </button>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}

type ReaderProps = FileActions & {
  file: Change
  links: Change[]
  files: Change[]
  select: (file: Change) => void
  back: () => void
  width: number
  rail: boolean
  active: boolean
  tunnelManager: DeviceTunnelManager | null
  reloading: boolean
}
export function ChangeReader({
  file,
  links,
  files,
  select,
  back,
  width,
  rail,
  active,
  device,
  tunnelManager,
  reloading,
  onOpenPath,
}: ReaderProps) {
  const { t } = useI18n()
  const actions = useChangeActions({ device, onOpenPath })(file)
  const [side, toggle] = useState(true)
  const [wrap, setWrap] = useState(true)
  const [untrackedWrap, setUntrackedWrap] = useState(false)
  const compact = width > 0 && width < 430
  const peers = files.filter((f) => f.source === file.source)
  const index = peers.findIndex((f) => f.id === file.id)
  const move = (delta: number) => select(peers[(index + delta + peers.length) % peers.length])
  const canSplit = width >= 800 && !isFresh(file) && file.status !== "deleted" && file.lines.length > 0
  const split = canSplit && side
  const navigation = (
    <div className="flex items-center gap-1">
      <PanelAction
        icon={ChevronLeft}
        title={t("changes.previousFile")}
        onClick={() => move(-1)}
        disabled={peers.length < 2}
      />
      <span className="text-xs whitespace-nowrap tabular-nums">
        {t("changes.file")} <span className="text-foreground">{index + 1}</span> / {peers.length}
      </span>
      <PanelAction
        icon={ChevronRight}
        title={t("changes.nextFile")}
        onClick={() => move(1)}
        disabled={peers.length < 2}
      />
    </div>
  )
  const canWrap =
    file.source === "new" ? untrackedWrap : file.lines.length > 0 && file.lines.length <= virtualThreshold
  const conflict = file.source === "conflict"
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className={cn(
          "flex min-h-16 shrink-0 items-center gap-1 border-b border-border/70 pt-0.5 pr-3 pb-1 pl-2",
          rail && "pl-4",
          compact && "gap-0 pr-2"
        )}
      >
        {!rail && <PanelAction icon={ArrowLeft} title={t("changes.back")} onClick={back} />}
        <FileTitle file={file} links={links} select={select} />
        <span className="grow" />
        {!file.partial && (width === 0 || width >= 350) && (
          <div className="pr-2">
            <Counts file={file} />
          </div>
        )}
        {canSplit && (
          <PanelAction
            title={t(split ? "changes.inline" : "changes.split")}
            icon={split ? AlignLeft : Columns2}
            onClick={() => toggle((v) => !v)}
          />
        )}
        {actions.open && <PanelAction title={t("panel.openItem")} icon={ExternalLink} onClick={actions.open} />}
        {actions.menu(wrap, canWrap ? () => setWrap((v) => !v) : undefined)}
      </div>
      {file.partial && (
        <p className="px-4 py-2 text-warning" role="status">
          {t("changes.partial")}
        </p>
      )}
      {file.source === "new" && device && tunnelManager ? (
        reloading ? (
          <p role="status" className="m-auto text-muted-foreground">
            {t("common.loading")}
          </p>
        ) : (
          active && (
            <Untracked
              key={file.fullPath}
              file={file}
              device={device}
              manager={tunnelManager}
              wrap={wrap}
              onWrapAvailable={setUntrackedWrap}
              compact={compact}
              navigation={navigation}
              onOpenPath={onOpenPath}
            />
          )
        )
      ) : file.lines.length > 0 ? (
        <CodeView
          file={file}
          split={split}
          wrap={wrap}
          compact={compact}
          navigation={navigation}
          onOpenPath={onOpenPath}
        />
      ) : (
        <>
          <div className="m-auto flex flex-col items-center gap-3 p-4 text-center">
            <p className="text-muted-foreground">
              {conflict
                ? t("changes.conflictHint")
                : file.status === "binary"
                  ? t("panel.binary")
                  : file.from
                    ? file.from + " → " + file.path
                    : t("changes.noText")}
            </p>
            {actions.open && (
              <Button type="button" variant="secondary" onClick={actions.open}>
                {t("panel.openItem")}
              </Button>
            )}
          </div>
          <FileFooter>{navigation}</FileFooter>
        </>
      )}
    </section>
  )
}
