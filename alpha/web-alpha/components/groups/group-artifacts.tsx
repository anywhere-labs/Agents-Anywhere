"use client"

import { useEffect, useRef, useState } from "react"
import { useGroups } from "./group-host"
import {
  ArrowUpRightIcon,
  ArchiveIcon,
  LinkIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  GitBranchIcon,
  GitPullRequestIcon,
} from "lucide-react"
import { toast } from "sonner"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { groupError } from "@/lib/groups/membership"
import { artifactFilename, artifactTarget, readArtifactFile, type Artifact } from "@/lib/groups/artifacts"
import type { RoomView } from "@/lib/groups/model"
import { useHostUi } from "@/lib/kernel"
import { formatSize } from "@/lib/workbench/time"

const icons = {
  link: LinkIcon,
  drive_file: FileTextIcon,
  git_branch: GitBranchIcon,
  github_issue: CircleDotIcon,
  github_pr: GitPullRequestIcon,
}
function name(a: Artifact) {
  if (!a.number || !a.kind.startsWith("github_")) return a.title
  const label = (a.kind === "github_pr" ? "PR #" : "Issue #") + a.number
  return a.title.includes(label) ? a.title : label + " · " + a.title
}

function Detail({ item }: { item: Artifact }) {
  const { t } = useI18n()
  return [
    item.repository,
    item.kind === "github_pr"
      ? "GitHub PR"
      : item.kind === "github_issue"
        ? "GitHub Issue"
        : item.kind === "drive_file"
          ? t("group.drive")
          : t(item.kind === "link" ? "group.linkFile" : "group.branch"),
    item.archived ? t("group.archived") : item.status,
    item.size_bytes != null ? formatSize(item.size_bytes) : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

export function ArtifactBubble({ item, open }: { item: Artifact; open: () => void }) {
  const Icon = icons[item.kind]
  return (
    <Bubble align="start" variant="secondary" className="max-w-full sm:max-w-[90%]">
      <BubbleContent
        render={<button type="button" disabled={item.archived} onClick={open} />}
        className="flex items-center gap-3 rounded-3xl bg-card! enabled:hover:bg-muted! disabled:cursor-not-allowed disabled:opacity-60 text-foreground px-4.5 py-3.5 text-left border-0"
      >
        <Icon className="size-[21px] shrink-0" strokeWidth={1.65} />
        <span className="flex min-w-0 flex-col gap-1 wrap-anywhere">
          <span className="text-sm font-medium leading-relaxed">{name(item)}</span>
          <span className="text-xs leading-normal text-muted-foreground">
            <Detail item={item} />
          </span>
        </span>
        {!item.archived && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground ml-1" />}
      </BubbleContent>
    </Bubble>
  )
}

export function RecentArtifacts({ room, open }: { room: RoomView; open: () => void }) {
  const { t } = useI18n()
  return (
    <div className="divide-y divide-border/60">
      {!room.artifacts.length && (
        <p className="px-2 py-2 text-xs leading-relaxed text-muted-foreground">{t("group.recentNone")}</p>
      )}
      {room.artifacts.slice(0, 3).map((item) => {
        const Icon = icons[item.kind]
        return (
          <button
            type="button"
            key={item.id}
            onClick={open}
            className="w-full flex gap-2.5 items-center px-2 text-sm h-10 hover:bg-surface-hover/60 text-left"
          >
            <Icon className="size-[17px] shrink-0 text-muted-foreground" strokeWidth={1.7} />
            <span className="truncate font-medium">{name(item)}</span>
            <span className="text-muted-foreground ml-auto text-xs max-w-1/4 truncate">
              {item.by || room.members.find((p) => p.id === item.participant_id)?.display_name}
            </span>
          </button>
        )
      })}
    </div>
  )
}

export function ArtifactTab({ room, retry }: { room: RoomView; retry: () => void }) {
  const { t, locale } = useI18n()
  const [filter, choose] = useState("all")
  const ui = useHostUi()
  const client = useGroups()?.client
  const [confirm, ask] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  async function download(file: Artifact) {
    if (!client || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(file.id)
    try {
      const blob = await readArtifactFile(client, room.id, file, controller.signal)
      controller.signal.throwIfAborted()
      const link = document.createElement("a")
      link.href = URL.createObjectURL(blob)
      link.download = artifactFilename(file)
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    } catch (error) {
      if (!controller.signal.aborted) toast.error(t(groupError(error)))
    } finally {
      active.current = null
      setBusy(undefined)
    }
  }
  const entries = room.artifacts.filter((item) => filter === "all" || item.kind.startsWith(filter))
  const days = new Map<string, Artifact[]>()
  for (const item of entries) {
    const day = Number.isFinite(Date.parse(item.created_at))
      ? new Date(item.created_at).toLocaleDateString(locale)
      : ""
    const list = days.get(day) ?? []
    list.push(item)
    days.set(day, list)
  }
  const fail = () => toast.error(t("group.failed"))
  return (
    <div className="flex flex-1 min-h-0 flex-col px-5 pt-4 pb-5 gap-6 overflow-y-auto overscroll-contain">
      <div className="flex flex-col gap-3.5">
        <h2 className="flex items-baseline gap-2 text-base font-medium pl-1">
          {t("group.recent")}
          <span className="text-xs text-muted-foreground font-normal tabular-nums">
            {room.artifacts.length}
          </span>
        </h2>
        <div className="flex flex-wrap gap-1" role="group" aria-label={t("group.artifacts")}>
          {Object.entries({
            all: t("group.all"),
            drive: t("group.drive"),
            github: "GitHub",
            git_branch: t("group.branch"),
            link: t("group.linkFile"),
          }).map(([id, label]) => (
            <Button
              key={id}
              className="px-2.5"
              size="sm"
              variant={filter === id ? "secondary" : "ghost"}
              aria-pressed={filter === id}
              onClick={() => choose(id)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {room.artifactLoadFailed && (
        <div className="flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
          {t("group.failed")}{" "}
          <Button variant="ghost" size="sm" onClick={retry}>
            {t("group.retry")}
          </Button>
        </div>
      )}
      {!days.size && !room.artifactLoadFailed && (
        <p className="p-2 text-sm text-muted-foreground">{t("group.emptyFiles")}</p>
      )}
      {[...days].map(([day, items]) => (
        <section key={day} className="shrink-0 space-y-1.5">
          <h3 className="pl-1 text-xs text-muted-foreground font-medium">{day}</h3>
          <div className="divide-y divide-border/60">
            {items.map((item) => {
              const Icon = icons[item.kind]
              const url = artifactTarget(item)
              const canDownload = item.kind === "drive_file" && client && !busy
              const actions =
                item.kind === "git_branch" ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("group.copy")}
                    onClick={() =>
                      navigator.clipboard
                        .writeText(item.branch || item.title)
                        .then(() => toast.success(t("group.copied")), fail)
                    }
                  >
                    <CopyIcon />
                  </Button>
                ) : item.kind === "drive_file" && client ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("drive.download")}
                    disabled={!!busy}
                    onClick={() => download(item)}
                  >
                    <DownloadIcon />
                  </Button>
                ) : null
              return (
                <div key={item.id} className="flex gap-2 items-center py-3.5">
                  <button
                    type="button"
                    className="flex flex-1 items-center gap-3 min-w-0 text-left"
                    disabled={!url && !canDownload}
                    onClick={() => (url ? ui.openExternalUrl(url) : download(item))}
                  >
                    <Icon className="size-5 shrink-0" strokeWidth={1.65} />
                    <span className="min-w-0 flex flex-col gap-1 wrap-anywhere">
                      <span className="font-medium text-sm">{name(item)}</span>
                      {item.summary && <span className="text-xs text-muted-foreground">{item.summary}</span>}
                      <span className="text-xs text-muted-foreground">
                        <Detail item={item} />
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {item.by || room.members.find((p) => p.id === item.participant_id)?.display_name}
                      </span>
                    </span>
                    {url && <ArrowUpRightIcon className="ml-auto size-4 shrink-0 text-muted-foreground" />}
                  </button>
                  {actions}
                  {client &&
                    item.canArchive &&
                    (confirm === item.id ? (
                      <div className="flex flex-col gap-1">
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() =>
                            client
                              .call("archive_artifact", { room_id: room.id, artifact_id: item.id })
                              .then(() => ask(undefined), fail)
                          }
                        >
                          {t("group.archiveAsk")}
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => ask(undefined)}>
                          {t("group.cancel")}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("group.archive")}
                        onClick={() => ask(item.id)}
                      >
                        <ArchiveIcon />
                      </Button>
                    ))}
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}
