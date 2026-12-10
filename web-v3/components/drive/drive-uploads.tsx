"use client"

import {
  ArrowUpDownIcon,
  CheckIcon,
  CircleAlertIcon,
  FileIcon,
  FolderOpenIcon,
  GlobeIcon,
  LaptopIcon,
  LoaderCircleIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react"

import { EmptyState } from "@/components/console/page-header"
import { driveFolderLabel } from "@/components/drive/drive-labels"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { driveBasename } from "@/lib/drive/paths"
import {
  isActiveTransferStatus,
  useDriveTransfers,
  type DriveTransferStatus,
  type DriveTransferTask,
} from "@/lib/drive/transfers-context"
import type { MessageKey } from "@/lib/i18n"
import { formatSize } from "@/lib/workbench/time"
import { tildePath } from "@/lib/workbench/tree"

const TERMINAL_STATUS_LABEL: Record<Exclude<DriveTransferStatus, "reading" | "uploading">, MessageKey> = {
  queued: "drive.uploadQueued",
  done: "drive.uploadDone",
  cancelled: "drive.uploadCancelled",
  failed: "drive.uploadFailed",
}

export function TransferRow({
  task,
  onCancel,
  onRetry,
  onDismiss,
  onOpenFile,
}: {
  task: DriveTransferTask
  onCancel: (id: string) => void
  onRetry: (id: string) => void
  onDismiss: (id: string) => void
  onOpenFile: (folder: string, fileId: string) => void
}) {
  const { t } = useI18n()
  const active = isActiveTransferStatus(task.status)
  const inProgress = task.status === "reading" || task.status === "uploading"
  const indeterminate = inProgress && Boolean(task.directStream)
  const percent = task.size > 0 ? Math.min(100, Math.round((task.transferred / task.size) * 100)) : 0
  const destLabel = driveFolderLabel(task.folder, driveBasename(task.folder), t)

  const phaseText =
    task.status === "reading"
      ? task.directStream
        ? t("drive.uploadHashing")
        : t("drive.uploadReading")
      : task.status === "uploading"
        ? task.directStream
          ? t("drive.uploadDirectStreaming")
          : t("drive.uploadUploading")
        : t(TERMINAL_STATUS_LABEL[task.status])

  return (
    <li className="flex items-start gap-3 py-3.5 first:pt-1 last:pb-1">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-raised text-muted-foreground">
        {inProgress ? (
          <LoaderCircleIcon className="size-4 animate-spin text-foreground" />
        ) : task.status === "done" ? (
          <CheckIcon className="size-4 text-success" />
        ) : task.status === "failed" ? (
          <CircleAlertIcon className="size-4 text-destructive" />
        ) : (
          <FileIcon className="size-4" />
        )}
      </div>

      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate text-sm font-medium text-foreground" title={task.name}>
            {task.name}
          </span>
          {inProgress && task.size > 0 && !indeterminate ? (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatSize(task.transferred)} / {formatSize(task.size)} · {percent}%
            </span>
          ) : (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {phaseText}
              {task.size > 0 && (task.status === "done" || indeterminate) ? ` · ${formatSize(task.size)}` : ""}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1">
            {task.sourceKind === "device" ? (
              <>
                <LaptopIcon className="size-3 shrink-0" aria-hidden />
                <span className="truncate" title={task.sourcePath}>
                  {t("drive.transferSourceDevice", { device: task.sourceDeviceName || "" })}
                  {task.sourcePath ? ` · ${tildePath(task.sourcePath)}` : ""}
                </span>
              </>
            ) : (
              <>
                <GlobeIcon className="size-3 shrink-0" aria-hidden />
                <span>{t("drive.transferSourceBrowser")}</span>
              </>
            )}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1">
            <FolderOpenIcon className="size-3 shrink-0" aria-hidden />
            <span>{t("drive.transferDest", { folder: destLabel })}</span>
          </span>
          {inProgress && !indeterminate && <span className="shrink-0">{phaseText}</span>}
        </div>

        {inProgress &&
          (indeterminate ? (
            <div className="pt-0.5">
              <div
                role="progressbar"
                aria-label={phaseText}
                className="h-1 w-full overflow-hidden rounded-full bg-foreground/15"
              >
                <div className="h-full w-2/5 animate-pulse rounded-full bg-primary/80 motion-reduce:animate-none" />
              </div>
            </div>
          ) : (
            <Progress value={percent} className="pt-0.5" />
          ))}

        {task.status === "failed" && task.error && (
          <p className="text-xs leading-relaxed text-destructive" title={task.error}>
            {task.error}
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {active ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("drive.uploadCancel", { name: task.name })}
            onClick={() => onCancel(task.id)}
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : (
          <>
            {task.status === "done" && task.fileId && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => onOpenFile(task.folder, task.fileId!)}
              >
                {t("drive.openInDrive")}
              </Button>
            )}
            {(task.status === "failed" || task.status === "cancelled") && (
              <Button type="button" variant="outline" size="xs" onClick={() => onRetry(task.id)}>
                <RotateCwIcon className="size-3" />
                {t("drive.uploadRetry")}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("common.close")}
              onClick={() => onDismiss(task.id)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </>
        )}
      </div>
    </li>
  )
}

/** Dedicated Transfers tab view on the Cloud Drive page. */
export function DriveTransfersPanel({
  onOpenFile,
}: {
  onOpenFile: (folder: string, fileId: string) => void
}) {
  const { t } = useI18n()
  const { tasks, cancel, retry, dismiss, dismissFinished } = useDriveTransfers()

  const activeTasks = tasks.filter((task) => isActiveTransferStatus(task.status))
  const historyTasks = tasks.filter((task) => !isActiveTransferStatus(task.status))

  if (tasks.length === 0) {
    return (
      <EmptyState
        icon={ArrowUpDownIcon}
        title={t("drive.transfersEmptyTitle")}
        description={t("drive.transfersEmptyDesc")}
      />
    )
  }

  return (
    <div className="flex flex-col gap-5">
      {activeTasks.length > 0 && (
        <section className="rounded-card bg-card p-4 sm:px-6">
          <div className="mb-2 flex items-center justify-between gap-3">
            <h2 className="text-sm font-medium text-foreground">
              {t("drive.transfersActiveSection", { count: activeTasks.length })}
            </h2>
          </div>
          <ul className="divide-y divide-border">
            {activeTasks.map((task) => (
              <TransferRow
                key={task.id}
                task={task}
                onCancel={cancel}
                onRetry={retry}
                onDismiss={dismiss}
                onOpenFile={onOpenFile}
              />
            ))}
          </ul>
        </section>
      )}

      {historyTasks.length > 0 && (
        <section className="rounded-card bg-card p-4 sm:px-6">
          <div className="mb-2 flex items-center justify-between gap-3">
            <h2 className="text-sm font-medium text-foreground">
              {t("drive.transfersHistorySection", { count: historyTasks.length })}
            </h2>
            <Button type="button" variant="ghost" size="xs" onClick={dismissFinished}>
              {t("drive.uploadsClear")}
            </Button>
          </div>
          <ul className="divide-y divide-border">
            {historyTasks.map((task) => (
              <TransferRow
                key={task.id}
                task={task}
                onCancel={cancel}
                onRetry={retry}
                onDismiss={dismiss}
                onOpenFile={onOpenFile}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
