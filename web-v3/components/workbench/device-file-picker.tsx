"use client"

// Pick a file directly on the work device to attach as an AAP `file_ref` (no file upload/copy needed).
import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowUpIcon, EyeIcon, EyeOffIcon, FileTextIcon, FolderIcon, HardDriveIcon, ImageIcon, LoaderCircleIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { IMAGE_EXT } from "@/components/workbench/file-browser"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, ListDirsResult } from "@/lib/types/v3"
import { formatSize } from "@/lib/workbench/time"
import { isWindowsDriveEntry, isWindowsDrivesRoot, isWindowsPath, tildePath } from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export function DeviceFilePickerDialog({
  open,
  onOpenChange,
  tunnelManager,
  device,
  deviceName,
  start,
  onPick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  deviceName: string
  start?: string
  onPick: (file: { path: string; name: string; size: number }) => void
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
        const sorted = res.entries.toSorted(
          (a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name)
        )
        const nextListing = { ...res, entries: sorted }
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
          <DialogTitle>{t("composer.deviceFileTitle", { device: deviceName })}</DialogTitle>
          <DialogDescription>{t("composer.deviceFileDesc")}</DialogDescription>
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
            {listing?.entries.map((entry) => (
              <li key={entry.path}>
                <button
                  type="button"
                  onClick={() => {
                    if (entry.is_dir) {
                      void load(entry.path)
                    } else {
                      onPick({ path: entry.path, name: entry.name, size: entry.size })
                      onOpenChange(false)
                    }
                  }}
                  className="flex h-8 w-full min-w-0 items-center gap-2 rounded-full px-3 text-left text-sm hover:bg-surface-hover"
                >
                  {isWindowsDriveEntry(entry) ? (
                    <HardDriveIcon className="size-4 shrink-0 text-muted-foreground" />
                  ) : entry.is_dir ? (
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  ) : IMAGE_EXT.test(entry.name) ? (
                    <ImageIcon className="size-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {!entry.is_dir && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {formatSize(entry.size)}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </div>
        {listing && (
          <p className="truncate font-mono text-xs text-muted-foreground" title={atDrivesRoot ? t("panel.thisPcDrives") : listing.path}>
            {atDrivesRoot ? t("panel.thisPcDrives") : tildePath(listing.path)}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}
