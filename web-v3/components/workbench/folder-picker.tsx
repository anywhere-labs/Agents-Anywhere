"use client"

// Picking a working directory on a device (v2 workspace-picker + file browser dialog): the home directory, the
// device's recent project folders, a folder browser (Device/list_dirs, folders only) and a typed path.
import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowUpIcon,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  HardDriveIcon,
  HomeIcon,
  LoaderCircleIcon,
  MessageSquareDashedIcon,
  PinIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, ListDirsResult } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  isHomeDirectory,
  isWindowsDriveEntry,
  isWindowsDrivesRoot,
  isWindowsPath,
  tildePath,
} from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export function FolderPickerDialog({
  open,
  onOpenChange,
  tunnelManager,
  device,
  start,
  onPick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  start?: string
  onPick: (path: string) => void
}) {
  const { t } = useI18n()
  const [listing, setListing] = useState<ListDirsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [typed, setTyped] = useState("")
  const [showHidden, setShowHidden] = useState(false)
  const showHiddenRef = useRef(false)

  const load = useCallback(
    async (path?: string, hidden?: boolean) => {
      if (!tunnelManager || !device) return
      const effectiveHidden = hidden ?? showHiddenRef.current
      setLoading(true)
      setError(null)
      try {
        const res = await tunnelManager.listDirs(device, path || "~", effectiveHidden)
        const nextListing: ListDirsResult = {
          ...res,
          entries: res.entries
            .filter((e) => e.is_dir && (effectiveHidden || !e.name.startsWith(".")))
            .sort((a, b) => a.name.localeCompare(b.name)),
        }
        setListing(nextListing)
        setTyped(isWindowsDrivesRoot(nextListing) ? "" : nextListing.path)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [device, tunnelManager]
  )

  useEffect(() => {
    if (!open) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void load(start)
    })
    return () => {
      alive = false
    }
  }, [load, open, start])

  const atDrivesRoot = isWindowsDrivesRoot(listing)
  const showDrivesShortcut = isWindowsPath(listing?.path)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-4 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("newConv.chooseDirectory")}</DialogTitle>
        </DialogHeader>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (typed.trim()) void load(typed.trim())
          }}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("newConv.up")}
            disabled={!listing?.parent}
            onClick={() => listing?.parent && void load(listing.parent)}
          >
            <ArrowUpIcon className="size-4" />
          </Button>
          {showDrivesShortcut && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("panel.drives")}
              title={t("panel.drives")}
              onClick={() => void load("/")}
            >
              <HardDriveIcon className="size-4" />
            </Button>
          )}
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            aria-label={t("newConv.typePath")}
            placeholder={atDrivesRoot ? t("panel.thisPcDrives") : t("newConv.typePath")}
            className="font-mono text-xs"
          />
          <Button
            type="button"
            variant={showHidden ? "secondary" : "ghost"}
            size="icon-sm"
            aria-label={t("panel.showHidden")}
            aria-pressed={showHidden}
            title={t("panel.showHidden")}
            onClick={() => {
              const next = !showHidden
              showHiddenRef.current = next
              setShowHidden(next)
              void load(listing?.path ?? start, next)
            }}
          >
            {showHidden ? <EyeIcon className="size-4" /> : <EyeOffIcon className="size-4" />}
          </Button>
        </form>
        <div className="h-72 overflow-y-auto rounded-2xl bg-background p-1.5">
          {loading && !listing && (
            <p className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              {t("common.loading")}
            </p>
          )}
          {error && <p className="p-3 text-xs text-destructive">{error}</p>}
          {listing?.entries.length === 0 && (
            <p className="p-6 text-center text-xs text-muted-foreground">{t("panel.emptyDir")}</p>
          )}
          <ul className="flex flex-col gap-0.5">
            {listing?.entries.map((e) => (
              <li key={e.path}>
                <button
                  type="button"
                  onClick={() => void load(e.path)}
                  className="flex h-8 w-full min-w-0 items-center gap-2 rounded-full px-3 text-left text-sm hover:bg-surface-hover"
                >
                  {isWindowsDriveEntry(e) ? (
                    <HardDriveIcon className="size-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 truncate">{e.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!listing || atDrivesRoot}
            onClick={() => {
              if (!listing || atDrivesRoot) return
              onPick(listing.path)
              onOpenChange(false)
            }}
          >
            <CheckIcon className="size-4" />
            {t("newConv.useThisFolder")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The directory menu's rows: no project (temporary), home, scrollable projects list, then browse. */
export function DirectoryOptions({
  value,
  recent,
  onPick,
  onBrowse,
}: {
  value: string | null
  recent: { cwd: string; name: string; pinned?: boolean }[]
  onPick: (cwd: string | null) => void
  onBrowse: () => void
}) {
  const { t } = useI18n()
  const isHome = isHomeDirectory(value)
  const nonHomeRecent = recent.filter((p) => !isHomeDirectory(p.cwd))
  const row = (key: string, active: boolean, icon: React.ReactNode, label: string, meta: string | null, onClick: () => void) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-10 w-full min-w-0 shrink-0 items-center gap-2.5 rounded-full px-3 text-left text-sm hover:bg-surface-hover",
        active && "bg-surface-raised"
      )}
    >
      <span className="flex shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="min-w-0 truncate text-foreground">{label}</span>
      {meta && <span className="min-w-0 flex-1 truncate text-right font-mono text-xs text-muted-foreground">{meta}</span>}
    </button>
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-0.5">
      {row("no-project", value === null, <MessageSquareDashedIcon />, t("newConv.noProject"), t("newConv.temporaryMeta"), () => onPick(null))}
      {row("home", isHome, <HomeIcon />, t("newConv.homeDirectory"), "~", () => onPick("~"))}
      {nonHomeRecent.length > 0 && (
        <>
          <p className="shrink-0 px-3 pt-2 pb-1 text-xs text-muted-foreground">{t("device.projects")}</p>
          <div className="sidebar-scroll-fade flex max-h-[min(14rem,40dvh)] min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain">
            {nonHomeRecent.map((p) =>
              row(
                p.cwd,
                value === p.cwd,
                p.pinned ? <PinIcon /> : <FolderIcon />,
                p.name,
                tildePath(p.cwd),
                () => onPick(p.cwd)
              )
            )}
          </div>
        </>
      )}
      <div className="mt-1 shrink-0 border-t border-border pt-1">
        {row("browse", false, <FolderIcon />, t("newConv.browse"), null, onBrowse)}
      </div>
    </div>
  )
}
