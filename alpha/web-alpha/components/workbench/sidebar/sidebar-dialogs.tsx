"use client"

/**
 * Sidebar-launched modal dialogs (Session rename, Create/Edit Project, Orches rename/delete,
 * and inline SAS device pairing). Rendered outside `<Sidebar>` so on mobile they never nest
 * inside Base UI's `<Drawer modal>` portal.
 */

import type { Dispatch, SetStateAction } from "react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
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
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { ProjectDialog, type ProjectDialogState } from "@/components/workbench/project-dialog"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import {
  bumpToTopWithOrderState,
  canonicalProjectOrderKey,
  computeNextOrderWatermark,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"
import { toggleIn, type useLocalPrefs } from "@/lib/workbench/local-prefs"
import {
  buildSidebarSections,
  DEFAULT_SIDEBAR_FILTER,
  type SortMode,
  type TemporarySessionContext,
} from "@/lib/workbench/tree"

type SetLocalPrefsFn = ReturnType<typeof useLocalPrefs>[1]

export interface SidebarDialogsProps {
  pathname: string
  devices: DeviceRecord[]
  sessions: SessionSummary[]
  deviceProjectsMap: Record<string, ProjectRecordView[]>
  deviceSortModes: Record<string, SortMode>
  pins: Set<string>
  excludedDeviceIds: Set<string>
  tempContext: TemporarySessionContext
  canonicalDeviceMap: Map<string, string>
  sidebarOrder: SidebarOrderState
  tunnelManager: DeviceTunnelManager | null
  isLocalDevice: (deviceId: string) => boolean
  isUnpairedRemote: (dev: DeviceRecord) => boolean
  renaming: { session: SessionSummary; title: string } | null
  setRenaming: Dispatch<SetStateAction<{ session: SessionSummary; title: string } | null>>
  submitRename: () => Promise<void>
  projectDialog: ProjectDialogState
  setProjectDialog: Dispatch<SetStateAction<ProjectDialogState>>
  renamingOrches: { id: string; title: string } | null
  setRenamingOrches: Dispatch<SetStateAction<{ id: string; title: string } | null>>
  deletingOrches: { id: string; title: string } | null
  setDeletingOrches: Dispatch<SetStateAction<{ id: string; title: string } | null>>
  activePairDevice: { id: string; name?: string } | null
  onClosePairDevice: () => void
  ensureDeviceProject: (
    deviceId: string,
    cwd: string,
    name?: string,
    insertAt?: "start" | "chronological" | "end"
  ) => Promise<ProjectRecordView>
  ensureProjectId: (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
    insertAt?: "start" | "chronological" | "end"
  ) => Promise<string>
  updateDeviceProject: (
    deviceId: string,
    projectId: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean }
  ) => Promise<ProjectRecordView>
  commitSidebarOrder: (patch: SidebarOrderState) => void
  setPrefs: SetLocalPrefsFn
  renameConversation: (id: string, title: string) => Promise<void>
  deleteConversation: (id: string) => Promise<void>
  onNavigateOrchesRoot: () => void
}

export function SidebarDialogs({
  pathname,
  devices,
  sessions,
  deviceProjectsMap,
  deviceSortModes,
  pins,
  excludedDeviceIds,
  tempContext,
  canonicalDeviceMap,
  sidebarOrder,
  tunnelManager,
  isLocalDevice,
  isUnpairedRemote,
  renaming,
  setRenaming,
  submitRename,
  projectDialog,
  setProjectDialog,
  renamingOrches,
  setRenamingOrches,
  deletingOrches,
  setDeletingOrches,
  activePairDevice,
  onClosePairDevice,
  ensureDeviceProject,
  ensureProjectId,
  updateDeviceProject,
  commitSidebarOrder,
  setPrefs,
  renameConversation,
  deleteConversation,
  onNavigateOrchesRoot,
}: SidebarDialogsProps) {
  const { t } = useI18n()

  return (
    <>
      {/* Session rename dialog */}
      <Dialog open={Boolean(renaming)} onOpenChange={(open) => !open && setRenaming(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("conv.renameTitle")}</DialogTitle>
          </DialogHeader>
          <form
            id="sidebar-rename"
            onSubmit={(e) => {
              e.preventDefault()
              void submitRename()
            }}
          >
            <Input
              autoFocus
              value={renaming?.title ?? ""}
              placeholder={t("conv.renamePlaceholder")}
              aria-label={t("conv.renameTitle")}
              onChange={(e) => setRenaming((r) => (r ? { ...r, title: e.target.value } : r))}
            />
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenaming(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="sidebar-rename">
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create / Edit Project dialog */}
      <ProjectDialog
        state={projectDialog}
        onClose={() => setProjectDialog(null)}
        devices={devices}
        isLocalDevice={isLocalDevice}
        isUnpairedRemote={isUnpairedRemote}
        tunnelManager={tunnelManager}
        onCreate={async ({ deviceId, cwd, name }) => {
          const created = await ensureDeviceProject(deviceId, cwd, name, "start")
          const key = `${deviceId}:${created.cwd}`
          const canonKey = canonicalProjectOrderKey(deviceId, created.cwd, canonicalDeviceMap)
          const unfilteredRegular = buildSidebarSections({
            devices,
            sessions,
            deviceProjectsMap,
            deviceSortModes,
            localPins: pins,
            filter: DEFAULT_SIDEBAR_FILTER,
            excludedDeviceIds,
            tempContext,
            sidebarOrder,
          }).regularProjects
          const nextPart = bumpToTopWithOrderState(
            sidebarOrder.projects,
            unfilteredRegular.map((g) => canonicalProjectOrderKey(g.deviceId, g.cwd, canonicalDeviceMap)),
            canonKey,
            computeNextOrderWatermark([created.updated_at, ...unfilteredRegular.map((g) => g.updated_at)])
          )
          if (nextPart) {
            commitSidebarOrder({ projects: nextPart })
          }
          setPrefs((p) => ({
            projectsSectionOpen: true,
            expandedProjects: toggleIn(p.expandedProjects ?? [], key, true),
          }))
          toast.success(t("common.saved"))
        }}
        onEdit={async ({ deviceId, projectId, cwd, originalName, name }) => {
          const id = await ensureProjectId(deviceId, { id: projectId, cwd, name: originalName })
          await updateDeviceProject(deviceId, id, { name })
          toast.success(t("common.saved"))
        }}
      />

      {/* Rename Orches conversation dialog */}
      <Dialog
        open={Boolean(renamingOrches)}
        onOpenChange={(open) => {
          if (!open) setRenamingOrches(null)
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("conv.rename")}</DialogTitle>
          </DialogHeader>
          <form
            id="sidebar-orches-rename"
            onSubmit={async (e) => {
              e.preventDefault()
              if (!renamingOrches) return
              const target = renamingOrches
              setRenamingOrches(null)
              await renameConversation(target.id, target.title)
            }}
          >
            <Input
              autoFocus
              value={renamingOrches?.title ?? ""}
              placeholder={t("conv.renamePlaceholder")}
              aria-label={t("conv.renameTitle")}
              onChange={(e) => setRenamingOrches((r) => (r ? { ...r, title: e.target.value } : r))}
            />
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenamingOrches(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="sidebar-orches-rename">
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Orches conversation confirmation */}
      <ConfirmDialog
        open={Boolean(deletingOrches)}
        onOpenChange={(open) => {
          if (!open) setDeletingOrches(null)
        }}
        title={t("assistant.deleteConfirmTitle")}
        description={t("assistant.deleteConfirmDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          if (!deletingOrches) return
          const targetId = deletingOrches.id
          setDeletingOrches(null)
          await deleteConversation(targetId)
          if (pathname === `/orches/${encodeURIComponent(targetId)}`) {
            onNavigateOrchesRoot()
          }
        }}
      />

      {/* Inline 4-stage SAS pairing dialog launched from encrypted device sidebar or revocation auto-recovery */}
      <PairDeviceDialog
        open={Boolean(activePairDevice)}
        onOpenChange={(open) => {
          if (!open) onClosePairDevice()
        }}
        deviceId={activePairDevice?.id}
        deviceNameHint={activePairDevice?.name}
      />
    </>
  )
}
