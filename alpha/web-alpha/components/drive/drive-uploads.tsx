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
  LockIcon,
  PaperclipIcon,
  RotateCwIcon,
  SmartphoneIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react"

import { EmptyState } from "@/components/console/page-header"
import { driveFolderLabel } from "@/components/drive/drive-labels"
import { Notice } from "@/components/field"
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

function renderSourceMeta(task: DriveTransferTask, t: ReturnType<typeof useI18n>["t"]) {
  switch (task.sourceKind) {
    case "device":
      return (
        <>
          <LaptopIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate" title={task.sourcePath}>
            {task.sourceDeviceName
              ? t("drive.transferSourceDevice", { device: task.sourceDeviceName })
              : t("drive.transferSourceDeviceFallback")}
            {task.sourcePath ? ` · ${tildePath(task.sourcePath)}` : ""}
          </span>
        </>
      )
    case "mcp":
      return (
        <>
          <TerminalIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate" title={task.sourcePath}>
            {task.sourceDeviceName
              ? t("drive.transferSourceMcp", { device: task.sourceDeviceName })
              : t("drive.transferSourceMcpFallback")}
            {task.sourcePath ? ` · ${tildePath(task.sourcePath)}` : ""}
          </span>
        </>
      )
    case "attachment":
      return (
        <>
          <PaperclipIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">
            {task.sourceDeviceName
              ? t("drive.transferSourceAttachmentTo", { device: task.sourceDeviceName })
              : t("drive.transferSourceAttachment")}
          </span>
        </>
      )
    case "mobile":
      return (
        <>
          <SmartphoneIcon className="size-3 shrink-0" aria-hidden />
          <span>{t("drive.transferSourceMobile")}</span>
        </>
      )
    case "browser":
    default:
      return (
        <>
          <GlobeIcon className="size-3 shrink-0" aria-hidden />
          <span>
            {task.fromRemote ? t("drive.transferSourceBrowserRemote") : t("drive.transferSourceBrowser")}
          </span>
        </>
      )
  }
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
  const hasByteProgress = task.size > 0 && task.transferred > 0
  const indeterminate = inProgress && Boolean(task.directStream) && !hasByteProgress
  const percent = task.size > 0 ? Math.min(100, Math.round((task.transferred / task.size) * 100)) : 0
  const destLabel = driveFolderLabel(task.folder, driveBasename(task.folder), t)
  const displayName = task.name || (task.encrypted ? t("drive.encryptedAttachment") : "file")
  const speedText =
    inProgress && task.bytesPerSecond && task.bytesPerSecond > 0
      ? ` · ${formatSize(task.bytesPerSecond)}/s`
      : ""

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

  const canCancel = active && task.canCancel !== false
  const canRetry = (task.status === "failed" || task.status === "cancelled") && task.canRetry !== false

  return (
    <li className="flex items-start gap-3 py-3.5 first:pt-1 last:pb-1">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-raised text-muted-foreground">
        {inProgress ? (
          <LoaderCircleIcon className="size-4 animate-spin text-foreground" />
        ) : task.status === "done" ? (
          <CheckIcon className="size-4 text-success" />
        ) : task.status === "failed" ? (
          <CircleAlertIcon className="size-4 text-destructive" />
        ) : task.encrypted ? (
          <LockIcon className="size-4" />
        ) : (
          <FileIcon className="size-4" />
        )}
      </div>

      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <span
            className="inline-flex min-w-0 items-center gap-1.5 truncate text-sm font-medium text-foreground"
            title={displayName}
          >
            {task.encrypted && <LockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
            <span className="truncate">{displayName}</span>
          </span>
          {inProgress && task.size > 0 && !indeterminate ? (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatSize(task.transferred)} / {formatSize(task.size)} · {percent}%{speedText}
            </span>
          ) : (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {phaseText}
              {task.size > 0 && (task.status === "done" || indeterminate) ? ` · ${formatSize(task.size)}` : ""}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1">{renderSourceMeta(task, t)}</span>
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
          canCancel ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("drive.uploadCancel", { name: displayName })}
              onClick={() => onCancel(task.id)}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null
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
            {canRetry && (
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
  const {
    tasks,
    remoteLoading,
    remoteError,
    refreshTransfers,
    cancel,
    retry,
    dismiss,
    dismissFinished,
  } = useDriveTransfers()

  const activeTasks = tasks.filter((task) => isActiveTransferStatus(task.status))
  const historyTasks = tasks.filter((task) => !isActiveTransferStatus(task.status))

  if (tasks.length === 0) {
    if (remoteLoading) {
      return (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
          <LoaderCircleIcon className="size-4 animate-spin" />
          <span>{t("drive.transfersLoading")}</span>
        </div>
      )
    }
    if (remoteError) {
      return (
        <Notice tone="error" icon={<CircleAlertIcon />}>
          <div className="flex items-center justify-between gap-3">
            <span>{t("drive.transfersLoadError")}</span>
            <Button type="button" variant="outline" size="xs" onClick={refreshTransfers}>
              <RotateCwIcon className="size-3" />
              {t("drive.uploadRetry")}
            </Button>
          </div>
        </Notice>
      )
    }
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
      {remoteError && (
        <Notice tone="error" icon={<CircleAlertIcon />}>
          <div className="flex items-center justify-between gap-3">
            <span>{t("drive.transfersLoadError")}</span>
            <Button type="button" variant="outline" size="xs" onClick={refreshTransfers}>
              <RotateCwIcon className="size-3" />
              {t("drive.uploadRetry")}
            </Button>
          </div>
        </Notice>
      )}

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
