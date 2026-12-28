"use client"

import { CloudUpload, Copy, Ellipsis, ExternalLink, WrapText } from "lucide-react"
import { toast } from "sonner"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { LocalPathDropdownActions } from "@/components/workbench/local-file-actions"
import { useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import type { TunnelDeviceRef } from "@/lib/mesh/tunnel/types"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { Change } from "@/lib/workbench/change-files"
import { devicePathBaseName } from "@/lib/workbench/tree"

export type FileActions = {
  device: TunnelDeviceRef | null
  onOpenPath?: (path: string, line?: number) => void
}

export const sourceKeys = {
  chat: "changes.chat",
  conflict: "changes.conflicts",
  staged: "panel.staged",
  work: "changes.unstaged",
  new: "panel.untracked",
} as const

export function useCopyText() {
  const { t } = useI18n()
  return async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success(t("common.copied"))
    } catch {
      toast.error(t("common.copyFailed"))
    }
  }
}

export function Counts({ file, grid }: { file: Pick<Change, "additions" | "deletions">; grid?: boolean }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-2 text-right font-mono text-xs tabular-nums">
      {(grid || !!file.additions) && (
        <span className={grid ? "min-w-9 text-success" : "text-success"}>
          {file.additions ? "+" + file.additions : ""}
        </span>
      )}
      {(grid || !!file.deletions) && (
        <span className={grid ? "min-w-8 text-destructive" : "text-destructive"}>
          {file.deletions ? "−" + file.deletions : ""}
        </span>
      )}
    </span>
  )
}

export function useChangeActions({ device, onOpenPath }: FileActions) {
  const { t } = useI18n()
  const copy = useCopyText()
  const workbench = useOptionalWorkbench()
  const local = isDesktopLocalTarget({ device, isLocalDevice: workbench?.isLocalDevice })
  const drive = useOptionalDriveTransfers()
  return (file: Change) => {
    const path = file.fullPath
    const name = devicePathBaseName(path)
    const directory = file.path.endsWith("/")
    const available = file.status !== "deleted" && device?.presence === "online"
    const open = available && onOpenPath ? () => onOpenPath(path) : undefined
    const upload =
      available && drive?.driveEnabled && !directory
        ? () => void drive.enqueueDeviceFile({ device, path, name })
        : undefined
    const kind = directory ? "folder" : "file"
    function context(event: React.MouseEvent) {
      openLocalPathContextMenu(event, {
        path,
        kind,
        isLocal: local && available,
        t,
        buildEntries: (entries) => [
          open ? { id: "open", icon: "external-link", label: t("panel.openInTab"), onSelect: open } : null,
          upload ? { id: "upload", icon: "arrow-up", label: t("drive.uploadToDrive"), onSelect: upload } : null,
          ...entries,
          { id: "copy-path", icon: "copy", label: t("panel.copyPath"), onSelect: () => void copy(path) },
          { id: "copy-name", icon: "copy", label: t("panel.copyName"), onSelect: () => void copy(name) },
        ],
      })
    }
    function menu(wrap?: boolean, toggle?: () => void) {
      return (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="pointer-coarse:size-10"
                aria-label={t("panel.fileMenu", { name })}
              />
            }
          >
            <Ellipsis className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {toggle && (
              <DropdownMenuItem onClick={toggle}>
                <WrapText />
                {t(wrap ? "changes.noWrap" : "changes.wrap")}
              </DropdownMenuItem>
            )}
            {open && (
              <DropdownMenuItem onClick={open}>
                <ExternalLink />
                {t("panel.openInTab")}
              </DropdownMenuItem>
            )}
            {upload && (
              <DropdownMenuItem onClick={upload}>
                <CloudUpload />
                {t("drive.uploadToDrive")}
              </DropdownMenuItem>
            )}
            {local && available && <LocalPathDropdownActions path={path} kind={kind} />}
            <DropdownMenuItem onClick={() => void copy(file.path)}>
              <Copy />
              {t("panel.copyRelative")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void copy(path)}>
              <Copy />
              {t("panel.copyPath")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void copy(name)}>
              <Copy />
              {t("panel.copyName")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }
    return { context, menu, open }
  }
}
