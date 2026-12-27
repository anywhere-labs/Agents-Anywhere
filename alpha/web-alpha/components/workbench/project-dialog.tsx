"use client"

// Create / Edit Project dialog matching the sleek two-part structure:
//   1. Top unified folder-icon + project name input bar
//   2. "Source folder" card with inline device picker ("Add folder on <Device ⌄>" / "在 <此电脑 ⌄> 上添加文件夹")
//      + pill "+ Add" trigger opening `FolderPickerDialog`, transitioning to a selected folder row once chosen.
import { useState } from "react"
import { ChevronDownIcon, FolderIcon, FolderPlusIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { DeviceProblemIcon, DeviceStatusIcon } from "@/components/workbench/device-status"
import { FolderPickerDialog } from "@/components/workbench/folder-picker"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { guardImeFormEnter } from "@/lib/ui/ime"
import type { DeviceRecord } from "@/lib/types/v3"
import { projectName, tildePath } from "@/lib/workbench/tree"

export type ProjectDialogState =
  | { mode: "create"; deviceId: string; cwd?: string; name?: string }
  | { mode: "edit"; deviceId: string; projectId?: string; cwd: string; originalName: string; name: string }
  | null

interface ProjectDialogProps {
  state: ProjectDialogState
  onClose: () => void
  devices: readonly DeviceRecord[]
  isLocalDevice: (deviceId: string) => boolean
  isUnpairedRemote: (dev: DeviceRecord) => boolean
  tunnelManager: DeviceTunnelManager | null
  onCreate: (args: { deviceId: string; cwd: string; name?: string }) => Promise<void>
  onEdit?: (args: { deviceId: string; projectId?: string; cwd: string; originalName: string; name: string }) => Promise<void>
}

export function ProjectDialog(props: ProjectDialogProps) {
  const { state, onClose } = props
  const dialogKey =
    state === null
      ? "closed"
      : state.mode === "create"
        ? `create:${state.deviceId}:${state.cwd ?? ""}`
        : `edit:${state.deviceId}:${state.projectId ?? state.cwd}`

  return (
    <Dialog
      open={Boolean(state)}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      {state && <ProjectDialogBody key={dialogKey} {...props} state={state} />}
    </Dialog>
  )
}

function ProjectDialogBody({
  state,
  onClose,
  devices,
  isLocalDevice,
  isUnpairedRemote,
  tunnelManager,
  onCreate,
  onEdit,
}: Omit<ProjectDialogProps, "state"> & { state: NonNullable<ProjectDialogState> }) {
  const { t, locale } = useI18n()

  const selectableDevices = devices.filter((d) => !isUnpairedRemote(d))
  const onlineDevices = selectableDevices.filter((d) => d.presence === "online")
  const initialDeviceId =
    state.mode === "edit"
      ? state.deviceId
      : selectableDevices.some((d) => d.id === state.deviceId && d.presence === "online")
        ? state.deviceId
        : (onlineDevices[0]?.id ?? state.deviceId)

  const [deviceId, setDeviceId] = useState(initialDeviceId)
  const [cwd, setCwd] = useState(state.cwd ?? "")
  const [name, setName] = useState(state.name ?? "")
  const [nameEdited, setNameEdited] = useState(Boolean(state.name))
  const [saving, setSaving] = useState(false)
  const [browseOpen, setBrowseOpen] = useState(false)

  const selectedDevice = devices.find((d) => d.id === deviceId) ?? null
  const friendlyDeviceName = (dev: DeviceRecord | null) => {
    if (!dev) return deviceId
    if (isLocalDevice(dev.id) && dev.name === "This Computer") {
      return t("projects.thisComputerShort")
    }
    return dev.name
  }

  const canSubmit =
    !saving &&
    (state.mode === "create"
      ? Boolean(selectedDevice && selectedDevice.presence === "online" && cwd.trim())
      : Boolean(onEdit && name.trim() && name.trim() !== state.name.trim()))

  const handleSubmit = async () => {
    if (!canSubmit) return
    setSaving(true)
    try {
      if (state.mode === "create") {
        const cleanCwd = cwd.trim()
        const cleanName = name.trim() || projectName(cleanCwd)
        await onCreate({ deviceId, cwd: cleanCwd, name: cleanName || undefined })
      } else if (onEdit) {
        const next = name.trim()
        if (next && (next !== state.originalName || next !== state.name.trim())) {
          await onEdit({
            deviceId: state.deviceId,
            projectId: state.projectId,
            cwd: state.cwd,
            originalName: state.originalName,
            name: next,
          })
        }
      }
      onClose()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const devicePicker = (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            disabled={saving || onlineDevices.length === 0}
            className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
          />
        }
      >
        <span className="max-w-44 truncate">{friendlyDeviceName(selectedDevice)}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="w-64">
        <DropdownMenuRadioGroup
          value={deviceId}
          onValueChange={(nextId) => {
            const id = String(nextId)
            if (id !== deviceId) {
              setDeviceId(id)
              setCwd("")
              if (!nameEdited) setName("")
            }
          }}
        >
          {selectableDevices.map((d) => (
            <DropdownMenuRadioItem
              key={d.id}
              value={d.id}
              disabled={d.presence !== "online"}
              closeOnClick
            >
              <DeviceStatusIcon device={d} />
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="min-w-0 truncate">{friendlyDeviceName(d)}</span>
                <DeviceProblemIcon device={d} withTooltip={false} />
              </span>
              {d.presence !== "online" && (
                <span className="text-xs text-muted-foreground">{t("devices.offline")}</span>
              )}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  return (
    <>
      <DialogContent className="gap-5 rounded-3xl p-6 sm:max-w-lg">
        <DialogHeader className="gap-0">
          <DialogTitle className="text-xl font-semibold tracking-tight">
            {state.mode === "edit" ? t("projects.editTitle") : t("projects.createModalTitle")}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {state.mode === "edit" ? t("projects.editDesc") : t("projects.createDesc")}
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSubmit()
          }}
        >
          {/* Top split folder-icon + project name bar */}
          <div className="flex h-11 w-full items-center rounded-xl border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/40">
            <div className="flex h-full w-11 shrink-0 items-center justify-center border-r border-border text-muted-foreground">
              <FolderIcon className="size-4" />
            </div>
            <input
              autoFocus
              value={name}
              disabled={saving}
              placeholder={t("projects.renamePlaceholder")}
              aria-label={t("projects.nameLabel")}
              onChange={(e) => {
                setName(e.target.value)
                setNameEdited(e.target.value.trim().length > 0)
              }}
              onKeyDown={(e) => {
                guardImeFormEnter(e)
              }}
              className="h-full min-w-0 flex-1 bg-transparent px-3.5 text-sm text-foreground placeholder:text-muted-foreground outline-none disabled:opacity-50"
            />
          </div>

          {/* Source folder section */}
          <div className="space-y-2.5">
            <p className="text-sm font-medium text-foreground">{t("projects.sourceFolder")}</p>
            <div className="rounded-2xl border border-border">
              {state.mode === "create" && !cwd.trim() ? (
                <div className="flex min-h-36 flex-col items-center justify-center gap-3.5 px-6 py-7 text-center">
                  {onlineDevices.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t("projects.onlineDeviceRequired")}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-center gap-0.5 text-sm text-muted-foreground">
                        {locale === "zh-CN" ? (
                          <>
                            <span>在</span>
                            {devicePicker}
                            <span>上添加文件夹</span>
                          </>
                        ) : (
                          <>
                            <span>Add folder on</span>
                            {devicePicker}
                          </>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="h-8 rounded-full px-3.5"
                        disabled={!selectedDevice || selectedDevice.presence !== "online" || saving}
                        onClick={() => setBrowseOpen(true)}
                      >
                        <FolderPlusIcon className="size-4" />
                        {t("projects.addFolderShort")}
                      </Button>
                    </>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-3 px-4 py-3.5">
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="max-h-16 overflow-y-auto font-mono text-sm wrap-anywhere text-foreground">{tildePath(cwd)}</p>
                    <p className="truncate text-xs text-muted-foreground">{friendlyDeviceName(selectedDevice)}</p>
                  </div>
                  {state.mode === "create" && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={saving}
                        onClick={() => setBrowseOpen(true)}
                      >
                        {t("projects.changeFolder")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={saving}
                        aria-label={t("device.clear")}
                        onClick={() => {
                          setCwd("")
                          if (!nameEdited) setName("")
                        }}
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right-aligned Cancel + Primary Create/Save footer */}
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              className="rounded-full px-4 text-muted-foreground hover:text-foreground"
              disabled={saving}
              onClick={onClose}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit" className="rounded-full px-5" disabled={!canSubmit}>
              {state.mode === "edit" ? t("common.save") : t("projects.createModalTitle")}
            </Button>
          </div>
        </form>
      </DialogContent>

      <FolderPickerDialog
        open={browseOpen && state.mode === "create" && Boolean(selectedDevice)}
        onOpenChange={setBrowseOpen}
        tunnelManager={tunnelManager}
        device={
          selectedDevice
            ? {
                id: selectedDevice.id,
                mode_hint: selectedDevice.mode_hint,
                presence: selectedDevice.presence,
              }
            : null
        }
        start={cwd.trim() || undefined}
        onPick={(path) => {
          setBrowseOpen(false)
          setCwd(path)
          if (!nameEdited) {
            setName(projectName(path))
          }
        }}
      />
    </>
  )
}
