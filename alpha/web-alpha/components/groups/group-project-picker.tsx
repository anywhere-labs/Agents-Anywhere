"use client"

import { ChevronDownIcon, FolderIcon, HomeIcon, MessageSquareDashedIcon } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { DirectoryOptions, FolderPickerDialog } from "@/components/workbench/folder-picker"
import { ProjectDialog } from "@/components/workbench/project-dialog"
import type { JoinChoice, Member } from "@/lib/groups/model"
import { groupProjectOptions } from "@/lib/groups/projects"
import { useWorkbench } from "@/lib/state/workbench-context"
import { deviceInfoCache, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { formatProjectDisplayName, isHomeDirectory } from "@/lib/workbench/tree"

export function useGroupProjects(
  deviceId: string | undefined,
  members: Member[] | undefined,
  selected: JoinChoice[],
  pick: string | null | undefined
) {
  const { sessions, deviceProjectsMap, tunnelManager } = useWorkbench()
  const tempContext = useTemporarySessionContext(deviceId ? [deviceId] : [])
  const sortMode = deviceInfoCache.get(tunnelManager, deviceId).settings?.sort_mode
  const records = deviceId ? deviceProjectsMap[deviceId] : undefined
  return useMemo(
    () =>
      deviceId
        ? groupProjectOptions({
            deviceId,
            members,
            selected,
            sessions,
            records,
            tempContext,
            sortMode,
            pick,
          })
        : { recommended: [], other: [], defaultCwd: undefined },
    [deviceId, members, selected, sessions, records, tempContext, sortMode, pick]
  )
}

type ProjectAction = "create" | "browse"

export function GroupProjectPicker({
  onAction,
  projects,
  cwd,
  onChange,
}: {
  onAction: (action: ProjectAction) => void
  projects: ReturnType<typeof groupProjectOptions>
  cwd?: string
  onChange: (cwd?: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const { recommended, other } = projects
  const current = recommended.find((p) => p.cwd === cwd) ?? other.find((p) => p.cwd === cwd)
  const name = cwd
    ? formatProjectDisplayName(cwd, current?.name, t("newConv.homeDirectory"))
    : t("newConv.noProject")
  const Icon = !cwd ? MessageSquareDashedIcon : isHomeDirectory(cwd) ? HomeIcon : FolderIcon
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button variant="outline" className="min-w-0 justify-start" aria-label={t("group.project")} />
        }
      >
        <Icon />
        <span className="truncate" title={cwd}>
          {name}
        </span>
        <ChevronDownIcon data-icon="inline-end" className="ml-auto text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        align="center"
        sideOffset={4}
        className="max-h-[min(25rem,calc(var(--available-height)-0.75rem))] w-[calc(var(--anchor-width)+1rem)] max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-1.5 sm:w-(--anchor-width)"
      >
        <DirectoryOptions
          value={cwd ?? null}
          recent={other}
          recommended={
            recommended.length
              ? {
                  label: t("group.recommendedProjects"),
                  otherLabel: t("group.otherProjects"),
                  items: recommended,
                }
              : undefined
          }
          onPick={(next) => {
            setOpen(false)
            onChange(next ?? undefined)
          }}
          onBrowse={() => onAction("browse")}
          onCreate={() => onAction("create")}
        />
      </PopoverContent>
    </Popover>
  )
}

// Replace the agent form while picking a folder or creating a project. The parent retains its draft.
export function useGroupProjectDialog(
  deviceId: string,
  groupName: string,
  cwd: string | undefined,
  onPick: (cwd: string) => void
) {
  const { t } = useI18n()
  const { devices, tunnelManager, isLocalDevice, ensureDeviceProject } = useWorkbench()
  const [panel, setPanel] = useState<{ action: ProjectAction; deviceId: string } | null>(null)
  const device = devices.find((d) => d.id === deviceId && d.mode_hint === "normal")
  function open(action: ProjectAction) {
    if (!tunnelManager || device?.presence !== "online") {
      toast.error(t("newConv.offline"))
      return
    }
    setPanel({ action, deviceId })
  }
  const close = () => setPanel((current) => (current === panel ? null : current))
  if (!panel || !device || panel.deviceId !== deviceId) {
    if (panel) setPanel(null)
    return { open, content: null }
  }
  const content =
    panel.action === "browse" ? (
      <FolderPickerDialog
        open
        onOpenChange={(show) => {
          if (!show) close()
        }}
        tunnelManager={tunnelManager}
        device={device}
        start={cwd}
        onPick={onPick}
      />
    ) : (
      <ProjectDialog
        state={{ mode: "create", deviceId, name: groupName.trim() }}
        onClose={close}
        devices={[device]}
        isLocalDevice={isLocalDevice}
        isUnpairedRemote={(d) => d.mode_hint !== "normal"}
        tunnelManager={tunnelManager}
        onCreate={async ({ cwd, name }) => {
          const created = await ensureDeviceProject(deviceId, cwd, name)
          onPick(created.cwd)
        }}
      />
    )
  return { open, content }
}
