"use client"

// Picking a working directory on a device (v2 workspace-picker + file browser dialog): the home directory, the
// device's recent project folders, a folder browser (Device/list_dirs + Device/fs_mkdir, folders only) and a typed path.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUpIcon,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  FolderPlusIcon,
  HardDriveIcon,
  HomeIcon,
  LoaderCircleIcon,
  MessageSquareDashedIcon,
  PinIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, ListDirsResult } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { findExactDirEntry, rankDirEntries, resolveTypedFilter } from "@/lib/workbench/folder-filter"
import {
  isHomeDirectory,
  isWindowsDriveEntry,
  isWindowsDrivesRoot,
  isWindowsPath,
  tildePath,
} from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

/** Pause after typing before the picker browses a different directory named in the path box. */
export const FOLDER_FILTER_DEBOUNCE_MS = 200

export function validateNewFolderName(raw: string): "empty" | "invalid" | null {
  const name = raw.trim()
  if (!name) return "empty"
  if (name === "." || name === ".." || /[\\/\0]/.test(name)) return "invalid"
  return null
}

export function joinChildDirectoryPath(parentPath: string, folderName: string): string {
  const name = folderName.trim()
  if (isWindowsPath(parentPath)) {
    const base = parentPath.replace(/[\\/]+$/, "")
    return `${base}\\${name}`
  }
  if (parentPath === "/") return `/${name}`
  return `${parentPath.replace(/\/+$/, "")}/${name}`
}

export function classifyNewFolderError(err: unknown): "unsupported" | "already_exists" | "other" {
  const info = inspectRpcError(err)
  if (info.meshCode === "method_not_found" || info.code === "method_not_found" || info.code === "unimplemented") {
    return "unsupported"
  }
  if (info.reason === "already_exists" || info.message.includes("already_exists")) {
    return "already_exists"
  }
  return "other"
}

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
  // The raw path the current listing was requested with (`~`, `C:/x`), so typing under it filters instead of reloading.
  const [requestedDir, setRequestedDir] = useState<string | null>(null)
  // A directory typed into the path box that couldn't be listed; shown as "no matching folders", not as an error.
  const [missingDir, setMissingDir] = useState<string | null>(null)
  const loadSeqRef = useRef(0)

  const [creatingOpen, setCreatingOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState("")
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const newFolderInputRef = useRef<HTMLInputElement>(null)

  const resetCreateForm = useCallback(() => {
    setCreatingOpen(false)
    setNewFolderName("")
    setCreateError(null)
    setCreating(false)
  }, [])

  const load = useCallback(
    async (path?: string, hidden?: boolean, opts?: { keepTyped?: boolean; quiet?: boolean }) => {
      if (!tunnelManager || !device) return
      const effectiveHidden = hidden ?? showHiddenRef.current
      const requested = path || "~"
      const seq = ++loadSeqRef.current
      setLoading(true)
      if (!opts?.quiet) setError(null)
      setCreateError(null)
      setCreatingOpen(false)
      setNewFolderName("")
      try {
        const res = await tunnelManager.listDirs(device, requested, effectiveHidden)
        // A newer load (faster typing, another click) superseded this one.
        if (seq !== loadSeqRef.current) return
        const nextListing: ListDirsResult = {
          ...res,
          entries: res.entries
            .filter((e) => e.is_dir && (effectiveHidden || !e.name.startsWith(".")))
            .sort((a, b) => a.name.localeCompare(b.name)),
        }
        setListing(nextListing)
        setRequestedDir(requested)
        setMissingDir(null)
        setError(null)
        if (!opts?.keepTyped) setTyped(isWindowsDrivesRoot(nextListing) ? "" : nextListing.path)
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        if (opts?.quiet) setMissingDir(requested)
        else setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    },
    [device, tunnelManager]
  )

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (!alive) return
      if (open) void load(start)
      else resetCreateForm()
    })
    return () => {
      alive = false
    }
  }, [load, open, resetCreateForm, start])

  useEffect(() => {
    if (!creatingOpen) return
    const frame = requestAnimationFrame(() => {
      newFolderInputRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [creatingOpen])

  const atDrivesRoot = isWindowsDrivesRoot(listing)
  const showDrivesShortcut = isWindowsPath(listing?.path)

  // Live filtering: the last path segment filters the folder on screen; a different parent directory is browsed after
  // a short pause, keeping what the user typed.
  const typedFilter = useMemo(
    () => resolveTypedFilter(typed, listing?.path, requestedDir),
    [listing?.path, requestedDir, typed]
  )
  const pendingDir = typedFilter.kind === "load" ? typedFilter.dir : null
  useEffect(() => {
    if (!open || pendingDir === null || pendingDir === missingDir) return
    const timer = setTimeout(() => {
      void load(pendingDir, undefined, { keepTyped: true, quiet: true })
    }, FOLDER_FILTER_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [load, missingDir, open, pendingDir])

  const visibleEntries = useMemo(() => {
    if (!listing || typedFilter.kind === "load") return []
    return typedFilter.kind === "filter" ? rankDirEntries(listing.entries, typedFilter.query) : listing.entries
  }, [listing, typedFilter])
  const waitingForTypedDir = pendingDir !== null && pendingDir !== missingDir
  const noTypedMatch =
    !creatingOpen &&
    Boolean(listing) &&
    ((pendingDir !== null && pendingDir === missingDir) ||
      (typedFilter.kind === "filter" && visibleEntries.length === 0))
  // Typing a folder's full name (`.../Agents-Anywhere`) picks that folder rather than its parent.
  const exactEntry =
    listing && typedFilter.kind === "filter" ? findExactDirEntry(listing.entries, typedFilter.query) : null
  const pickPath = exactEntry?.path ?? listing?.path ?? null
  const canPick = Boolean(listing) && !atDrivesRoot && pendingDir === null

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!tunnelManager || !device || !listing || atDrivesRoot || creating) return
    const invalid = validateNewFolderName(newFolderName)
    if (invalid === "empty") return
    if (invalid === "invalid") {
      setCreateError(t("newConv.newFolderInvalidName"))
      return
    }
    const targetPath = joinChildDirectoryPath(listing.path, newFolderName)
    setCreating(true)
    setCreateError(null)
    try {
      const created = await tunnelManager.makeDir(device, targetPath, false)
      setCreating(false)
      resetCreateForm()
      await load(created.path)
    } catch (err) {
      setCreating(false)
      const kind = classifyNewFolderError(err)
      if (kind === "unsupported") {
        setCreateError(t("newConv.newFolderUnsupported"))
      } else if (kind === "already_exists") {
        setCreateError(t("newConv.newFolderAlreadyExists"))
      } else {
        setCreateError(inspectRpcError(err).message)
      }
    }
  }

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
              void load(listing?.path ?? start, next, { keepTyped: true })
            }}
          >
            {showHidden ? <EyeIcon className="size-4" /> : <EyeOffIcon className="size-4" />}
          </Button>
        </form>
        <div className="h-72 overflow-y-auto rounded-2xl bg-background p-1.5">
          {creatingOpen && (
            <form
              onSubmit={handleCreateFolder}
              className="mb-1.5 flex flex-col gap-1.5 rounded-xl border border-border/80 bg-surface-raised/60 p-2"
            >
              <div className="flex items-center gap-1.5">
                <FolderPlusIcon className="ml-1 size-4 shrink-0 text-muted-foreground" />
                <Input
                  ref={newFolderInputRef}
                  value={newFolderName}
                  onChange={(e) => {
                    setNewFolderName(e.target.value)
                    if (createError) setCreateError(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      e.stopPropagation()
                      resetCreateForm()
                    }
                  }}
                  aria-label={t("newConv.newFolderPlaceholder")}
                  placeholder={t("newConv.newFolderPlaceholder")}
                  disabled={creating}
                  className="h-8 flex-1 text-xs"
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={creating || !newFolderName.trim()}
                  className="h-8 shrink-0 px-2.5"
                >
                  {creating ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <CheckIcon className="size-3.5" />}
                  {t("newConv.newFolderCreate")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("common.cancel")}
                  disabled={creating}
                  onClick={resetCreateForm}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
              {createError && <p className="px-1 text-xs text-destructive">{createError}</p>}
            </form>
          )}
          {loading && !listing && (
            <p className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              {t("common.loading")}
            </p>
          )}
          {error && <p className="p-3 text-xs text-destructive">{error}</p>}
          {!creatingOpen && listing?.entries.length === 0 && typedFilter.kind === "all" && (
            <p className="p-6 text-center text-xs text-muted-foreground">{t("panel.emptyDir")}</p>
          )}
          {waitingForTypedDir && listing && (
            <p className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              {t("common.loading")}
            </p>
          )}
          {noTypedMatch && (
            <p className="p-6 text-center text-xs text-muted-foreground">{t("newConv.noMatchingFolders")}</p>
          )}
          <ul className="flex flex-col gap-0.5">
            {visibleEntries.map((e) => (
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
        <DialogFooter className="sm:items-center sm:justify-between">
          <Button
            type="button"
            variant="outline"
            disabled={!listing || atDrivesRoot || loading || creating}
            onClick={() => {
              setCreateError(null)
              setCreatingOpen(true)
              requestAnimationFrame(() => newFolderInputRef.current?.focus())
            }}
          >
            <FolderPlusIcon className="size-4" />
            {t("newConv.newFolder")}
          </Button>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              disabled={!canPick || creating}
              onClick={() => {
                if (!canPick || !pickPath) return
                onPick(pickPath)
                onOpenChange(false)
              }}
            >
              <CheckIcon className="size-4" />
              {t("newConv.useThisFolder")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type DirectoryProject = { cwd: string; name: string; pinned?: boolean }

/** The directory menu's rows: no project (temporary), home, scrollable projects list, then browse. */
export function DirectoryOptions({
  value,
  recent,
  recommended,
  onPick,
  onBrowse,
  onCreate,
}: {
  value: string | null
  recent: DirectoryProject[]
  recommended?: { label: string; otherLabel: string; items: DirectoryProject[] }
  onPick: (cwd: string | null) => void
  onBrowse: () => void
  onCreate?: () => void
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
  const projectRow = (p: DirectoryProject) =>
    row(p.cwd, value === p.cwd, p.pinned ? <PinIcon /> : <FolderIcon />, p.name, tildePath(p.cwd), () => onPick(p.cwd))
  const label = (title: string) => (
    <p className="shrink-0 px-3 pt-2 pb-1 text-xs text-muted-foreground">{title}</p>
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-0.5">
      {row("no-project", value === null, <MessageSquareDashedIcon />, t("newConv.noProject"), t("newConv.temporaryMeta"), () => onPick(null))}
      {row("home", isHome, <HomeIcon />, t("newConv.homeDirectory"), "~", () => onPick("~"))}
      {(recommended || nonHomeRecent.length > 0) && (
        <>
          {label(recommended?.label ?? t("device.projects"))}
          <div className="sidebar-scroll-fade flex max-h-[min(14rem,40dvh)] min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain">
            {recommended?.items.map(projectRow)}
            {recommended && nonHomeRecent.length > 0 && label(recommended.otherLabel)}
            {nonHomeRecent.map(projectRow)}
          </div>
        </>
      )}
      <div className="mt-1 shrink-0 border-t border-border pt-1">
        {onCreate && row("create", false, <FolderPlusIcon />, t("projects.createModalTitle"), null, onCreate)}
        {row("browse", false, <FolderIcon />, t("newConv.browse"), null, onBrowse)}
      </div>
    </div>
  )
}
