"use client"

/**
 * Isolated leaf chrome components for `WorkbenchSidebar` that subscribe to `useSidebar()`
 * independently so toggling sidebar collapse (`⌘B`) never re-renders the main sidebar body or
 * its 70+ project/session rows.
 */

import { memo } from "react"
import { PanelLeftIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useSidebar } from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ResizeHandle } from "@/components/workbench/resize-handle"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import type { SessionSummary } from "@/lib/types/v3"

/** The sidebar's width, owned by the shell (it sets `--sidebar-width` on the sidebar's wrapper). */
export interface SidebarResize {
  width: number
  min: number
  max: number
  preview: (width: number) => void
  commit: (width: number) => void
  reset: () => void
  onResizing: (resizing: boolean) => void
}

export const SidebarCollapseButton = memo(function SidebarCollapseButton() {
  const { t } = useI18n()
  const { isMobile, toggleSidebar } = useSidebar()
  if (isMobile) return null
  return (
    <Tooltip hideOnWindowsDesktop>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("shell.collapseSidebar")}
            onClick={toggleSidebar}
          />
        }
      >
        <PanelLeftIcon className="size-4" />
      </TooltipTrigger>
      <TooltipContent>
        {t("shell.collapseSidebar")} · {isMacPlatform() ? "⌘B" : "Ctrl+B"}
      </TooltipContent>
    </Tooltip>
  )
})

export const SidebarResizeRail = memo(function SidebarResizeRail({
  resize,
}: {
  readonly resize: SidebarResize
}) {
  const { t } = useI18n()
  const { isMobile, state } = useSidebar()
  if (isMobile || state !== "expanded") return null
  return (
    <ResizeHandle
      edge="right"
      width={resize.width}
      min={resize.min}
      max={resize.max}
      label={t("shell.resizeSidebar")}
      title={t("shell.resizeHint")}
      onPreview={resize.preview}
      onCommit={resize.commit}
      onReset={resize.reset}
      onResizing={resize.onResizing}
    />
  )
})

export const SidebarRenameDialog = memo(function SidebarRenameDialog({
  renaming,
  onChangeRenaming,
  onSubmitRename,
}: {
  readonly renaming: { session: SessionSummary; title: string } | null
  readonly onChangeRenaming: (next: { session: SessionSummary; title: string } | null) => void
  readonly onSubmitRename: () => void
}) {
  const { t } = useI18n()
  return (
    <Dialog open={Boolean(renaming)} onOpenChange={(open) => !open && onChangeRenaming(null)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("conv.renameTitle")}</DialogTitle>
        </DialogHeader>
        <form
          id="sidebar-rename"
          onSubmit={(e) => {
            e.preventDefault()
            onSubmitRename()
          }}
        >
          <Input
            autoFocus
            value={renaming?.title ?? ""}
            placeholder={t("conv.renamePlaceholder")}
            aria-label={t("conv.renameTitle")}
            onChange={(e) =>
              onChangeRenaming(renaming ? { ...renaming, title: e.target.value } : null)
            }
          />
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => onChangeRenaming(null)}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="sidebar-rename">
            {t("common.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
})
