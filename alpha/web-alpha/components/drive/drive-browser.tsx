"use client"

// The drive page (docs/v3/client-experience-proposal.md §2.6): one folder of the account's cloud drive at a time as a
// plain list — breadcrumbs to move up, folders then files with size, modified time and expiry, per-row actions (open,
// download, rename, move, copy the `drive:/…` reference, delete). A file opens its own page (`file=<id>`): download,
// or preview in a window, and its details. Uploads go into the open folder (button, or drop files on the page).
// Orches' workspace (/Orches) is listed read-only apart from deletes.

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react"
import {
  CircleAlertIcon,
  FileXIcon,
  CloudOffIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  FolderSyncIcon,
  FolderXIcon,
  LinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  UploadIcon,
  XIcon,
} from "lucide-react"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { EmptyState, PageContainer, PageHeader } from "@/components/console/page-header"
import { DriveBreadcrumbs } from "@/components/drive/drive-breadcrumbs"
import { DriveEntryList, driveRowLabel, type DriveRowHandlers } from "@/components/drive/drive-entry-list"
import { DriveFilePage } from "@/components/drive/drive-file-page"
import { driveErrorMessage, driveFolderLabel } from "@/components/drive/drive-labels"
import { DriveMoveDialog } from "@/components/drive/drive-move-dialog"
import { DriveNameDialog } from "@/components/drive/drive-name-dialog"
import { clearDrivePreviewCache, DrivePreview } from "@/components/drive/drive-preview"
import { DriveShareLinkDialog } from "@/components/drive/drive-share-link-dialog"
import { DriveTransfersPanel } from "@/components/drive/drive-uploads"
import { DriveUsage } from "@/components/drive/drive-usage"
import { Notice } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { classifyIncomingAttachments, extractIncomingFromDataTransfer } from "@/lib/attachments/incoming"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ControlApiError } from "@/lib/api/control-http"
import { createHostDriveClient } from "@/lib/api/host-http-client"
import {
  appendDrivePage,
  canWriteInto,
  driveRows,
  fileRow,
  type DriveRow,
} from "@/lib/drive/entries"
import { DRIVE_ROOT, driveBasename, driveJoin, driveParent, isOrchesPath } from "@/lib/drive/paths"
import { useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import { useHostHttp, useHostMirror, useHostUi } from "@/lib/kernel"
import { getMobileBridge } from "@/lib/mobile-embed/bridge"
import type { DriveEntriesResponse, DriveQuotaView } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

/** Files fetched per page (the server's maximum); "show more" fetches the next page. */
const PAGE_SIZE = 1000

/** Listing errors that mean "this folder is not there" rather than "something went wrong". */
const MISSING_FOLDER = new Set(["drive_path_not_found", "drive_not_a_folder", "drive_invalid_path"])

type Loaded = { path: string; listing?: DriveEntriesResponse; error?: unknown; at: number }
type NameRequest = { mode: "create" } | { mode: "rename"; row: DriveRow }

/**
 * A dialog's subject, kept while the dialog animates closed so its content does not blank out. `key` changes with
 * every opening, so a dialog reopened mid-animation still starts fresh.
 */
function useDialogSubject<T>() {
  const [state, setState] = useState<{ subject: T | null; open: boolean; key: number }>({
    subject: null,
    open: false,
    key: 0,
  })
  const show = useCallback((subject: T) => setState((s) => ({ subject, open: true, key: s.key + 1 })), [])
  const hide = useCallback(() => setState((s) => ({ ...s, open: false })), [])
  return { ...state, show, hide }
}

const isFileDrag = (event: DragEvent) => Array.from(event.dataTransfer.types).includes("Files")

export type DriveTab = "files" | "transfers"

export function DriveBrowser({
  path,
  file = null,
  tab = "files",
  embedMode = false,
  onTabChange,
  onNavigate,
  onOpenFile,
}: {
  path: string
  /** The file of the folder whose page is open (by id), e.g. one a reply linked to. */
  file?: string | null
  tab?: DriveTab
  /** True inside `aa.native/3` mobile embed: top bar & actions belong to native Liquid Glass chrome. */
  embedMode?: boolean
  onTabChange?: (next: DriveTab) => void
  onNavigate: (path: string) => void
  onOpenFile: (folder: string, fileId: string) => void
}) {
  const { t, locale } = useI18n()
  const hostHttp = useHostHttp()
  const hostUi = useHostUi()
  const hasAccount = useHostMirror((s) => s.accountId !== null)
  const driveClient = useMemo(() => createHostDriveClient(hostHttp), [hostHttp])
  const optionalTransfers = useOptionalDriveTransfers()
  const transfers = useMemo(
    () =>
      optionalTransfers ?? {
        activeCount: 0,
        completedRevision: 0,
        enqueueBrowserFiles: (): void => undefined,
        refreshTransfers: (): Promise<void> => Promise.resolve(),
      },
    [optionalTransfers],
  )

  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [quota, setQuota] = useState<DriveQuotaView | null>(null)
  const [loading, setLoading] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [dragDepth, setDragDepth] = useState(0)
  // The open file's preview window (by id), and the file itself when the listing does not hold it (past "show more").
  const [previewing, setPreviewing] = useState<string | null>(null)
  const [fetched, setFetched] = useState<{ id: string; row?: DriveRow; error?: unknown } | null>(null)
  const nameDialog = useDialogSubject<NameRequest>()
  const moveDialog = useDialogSubject<DriveRow>()
  const deleteDialog = useDialogSubject<DriveRow>()
  const shareLinkDialog = useDialogSubject<Extract<DriveRow, { kind: "file" }>>()
  const fileInput = useRef<HTMLInputElement>(null)
  const loadSeq = useRef(0)
  const loadAbortRef = useRef<AbortController | null>(null)
  // How many files of the folder are shown: a reload (after an upload or a delete) fetches as many again, so "show
  // more" is not undone by the next change.
  const shown = useRef<{ path: string; count: number }>({ path: "", count: 0 })
  const [loadingMore, setLoadingMore] = useState(false)

  const load = useCallback(async () => {
    if (!hasAccount) return
    loadAbortRef.current?.abort()
    const controller = new AbortController()
    loadAbortRef.current = controller
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const want = shown.current.path === path ? shown.current.count : 0
      let listing = await driveClient.listEntries(path, {
        limit: PAGE_SIZE,
        signal: controller.signal,
      })
      while (listing.files.length < Math.min(want, listing.total_files)) {
        const next = await driveClient.listEntries(path, {
          limit: PAGE_SIZE,
          offset: listing.files.length,
          signal: controller.signal,
        })
        if (next.files.length === 0) break
        listing = appendDrivePage(listing, next)
      }
      if (seq !== loadSeq.current || controller.signal.aborted) return
      shown.current = { path, count: listing.files.length }
      setLoaded({ path, listing, at: Date.now() })
      setQuota(listing.quota)
    } catch (error) {
      if (seq !== loadSeq.current || controller.signal.aborted) return
      setLoaded({ path, error, at: Date.now() })
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [driveClient, hasAccount, path])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
      loadAbortRef.current?.abort()
    }
  }, [load])

  // A listing of another folder (the one just left) is never shown for this one.
  const current = loaded?.path === path ? loaded : null
  const listing = current?.listing

  const loadMore = async () => {
    if (!hasAccount || !listing || loadingMore) return
    const seq = loadSeq.current
    setLoadingMore(true)
    try {
      const next = await driveClient.listEntries(path, {
        limit: PAGE_SIZE,
        offset: listing.files.length,
      })
      // A reload or another folder since: its listing stands.
      if (seq !== loadSeq.current) return
      const merged = appendDrivePage(listing, next)
      shown.current = { path, count: merged.files.length }
      setLoaded({ path, listing: merged, at: Date.now() })
      setQuota(next.quota)
    } catch (error) {
      hostUi.toast(driveErrorMessage(error, t), "danger")
    } finally {
      setLoadingMore(false)
    }
  }
  const loadError = current?.error
  const rows = useMemo(() => (listing ? driveRows(listing, locale) : []), [listing, locale])
  const enabled = quota?.enabled ?? null
  const writable = enabled === true && canWriteInto(path) && !loadError
  const folderLabel = driveFolderLabel(path, driveBasename(path), t)
  const listed = file ? rows.find((row) => row.kind === "file" && row.id === file) : undefined
  const openRow = listed ?? (file && fetched?.id === file ? fetched.row : undefined)
  const openFile = openRow?.kind === "file" ? openRow : null
  const fetchedError = file && !listed && fetched?.id === file ? fetched.error : undefined
  const fileMissing = Boolean(
    fetchedError &&
      ((fetchedError instanceof ControlApiError &&
        (MISSING_FOLDER.has(fetchedError.code) || fetchedError.code === "not_found" || fetchedError.status === 404)) ||
        false)
  )
  const fileLoadError = fetchedError && !fileMissing ? fetchedError : undefined
  const filePage = file !== null
  const fileListed = Boolean(listed)
  const [fileRetryNonce, setFileRetryNonce] = useState(0)

  useEffect(() => {
    if (!file || !listing || fileListed || !hasAccount) return
    const controller = new AbortController()
    void (async () => {
      try {
        const res = await driveClient.fetchDownloadUrl(file, controller.signal)
        if (!controller.signal.aborted) setFetched({ id: file, row: fileRow(res.file) })
      } catch (error) {
        if (!controller.signal.aborted) setFetched({ id: file, error })
      }
    })()
    return () => {
      controller.abort()
    }
  }, [driveClient, file, fileListed, fileRetryNonce, hasAccount, listing])

  // Refresh the folder listing whenever any background Drive upload completes.
  const prevCompletedRef = useRef(transfers.completedRevision)
  useEffect(() => {
    if (prevCompletedRef.current === transfers.completedRevision) return
    prevCompletedRef.current = transfers.completedRevision
    void load()
  }, [load, transfers.completedRevision])

  const startUploads = (files: readonly File[]) => {
    transfers.enqueueBrowserFiles(files, path, { quotaOverride: quota, notify: true })
  }

  const copyRef = async (ref: string) => {
    try {
      await hostUi.copyText(ref)
      hostUi.toast(t("drive.refCopied"), "success", { description: ref })
    } catch {
      hostUi.toast(t("common.copyFailed"), "danger")
    }
  }

  const download = async (row: DriveRow) => {
    if (row.kind !== "file" || !hasAccount) return
    try {
      const res = await driveClient.fetchDownloadUrl(row.id)
      // On Browser/Desktop `openExternalUrl` opens the presigned attachment URL so the browser saves
      // the file; on Mobile Bridge it routes to native `nav.open_link`.
      hostUi.openExternalUrl(res.download.url)
    } catch (err) {
      hostUi.toast(driveErrorMessage(err, t, row.name), "danger")
    }
  }

  const handlers: DriveRowHandlers = {
    onOpen: (row) => {
      if (row.kind === "folder") onNavigate(row.path)
    },
    onDownload: (row) => void download(row),
    onShareLink: (row) => {
      if (row.kind === "file" && !row.encrypted) shareLinkDialog.show(row)
    },
    onRename: (row) => nameDialog.show({ mode: "rename", row }),
    onMove: (row) => moveDialog.show(row),
    onCopyRef: (row) => void copyRef(row.ref),
    onDelete: (row) => deleteDialog.show(row),
  }

  /** New folder or rename; throws to keep the dialog open with the error. */
  const submitName = async (name: string) => {
    const request = nameDialog.subject
    if (!hasAccount || !request) return
    if (request.mode === "create") {
      await driveClient.createFolder(driveJoin(path, name))
      hostUi.toast(t("drive.folderCreated", { name }), "success")
    } else {
      const { row } = request
      const target = driveJoin(driveParent(row.path), name)
      if (target !== row.path) {
        if (row.kind === "folder") await driveClient.moveFolder(row.id, target)
        else await driveClient.moveFile(row.id, target)
        hostUi.toast(t("drive.renamed", { name }), "success")
      }
    }
    nameDialog.hide()
    await load()
  }

  const toDelete = deleteDialog.subject
  const confirmDelete = async () => {
    if (!hasAccount || !toDelete) return
    setDeleting(true)
    try {
      if (toDelete.kind === "folder") {
        const res = await driveClient.deleteFolder(toDelete.id)
        hostUi.toast(
          res.deleted_files > 0
            ? t("drive.deletedFolderFiles", { count: res.deleted_files })
            : t("drive.deletedFolder"),
          "success",
        )
      } else {
        await driveClient.deleteFile(toDelete.id)
        hostUi.toast(t("drive.deletedFile"), "success")
      }
      deleteDialog.hide()
      if (toDelete.kind === "file" && toDelete.id === file) {
        onNavigate(path)
        return
      }
      await load()
    } catch (err) {
      hostUi.toast(driveErrorMessage(err, t), "danger")
    } finally {
      setDeleting(false)
    }
  }
  const deleteName = !toDelete
    ? ""
    : toDelete.kind === "folder"
      ? driveFolderLabel(toDelete.path, toDelete.name, t)
      : toDelete.nameHidden
        ? t("drive.encryptedFile")
        : toDelete.name
  const deleteNote = !toDelete
    ? null
    : toDelete.kind === "folder" && toDelete.system === "transfers"
      ? t("drive.deleteTransfersNote")
      : isOrchesPath(toDelete.path)
        ? t("drive.deleteOrchesNote")
        : null

  const activeTab: DriveTab = filePage ? "files" : tab
  const handleTabChange = (next: string) => {
    const resolved: DriveTab = next === "transfers" ? "transfers" : "files"
    if (embedMode && resolved === "transfers") {
      transfers.refreshTransfers()
    }
    onTabChange?.(resolved)
  }

  // Sync the top-right native Liquid Glass button group (`[新建文件夹  上传]`) with the current
  // Drive folder & write permissions in mobile embed mode, and handle native button triggers.
  const canMutateFolder = Boolean(enabled && writable && !filePage && activeTab === "files")
  useEffect(() => {
    if (!embedMode) return
    getMobileBridge().setChromeActions({
      subtitle: path,
      actions: [
        {
          id: "drive.new_folder",
          label: t("drive.newFolder"),
          symbol: "folder.badge.plus",
          disabled: !canMutateFolder,
        },
        {
          id: "drive.upload",
          label: t("drive.upload"),
          symbol: "arrow.up.to.line",
          disabled: !canMutateFolder,
        },
      ],
    })
  }, [canMutateFolder, embedMode, path, t])

  const driveActionHandlersRef = useRef({
    canMutateFolder,
    openCreateFolder: () => nameDialog.show({ mode: "create" }),
    openUploadPicker: () => fileInput.current?.click(),
    reload: () => {
      clearDrivePreviewCache()
      void load()
      transfers.refreshTransfers()
    },
    refreshTransfers: () => transfers.refreshTransfers(),
  })
  useEffect(() => {
    driveActionHandlersRef.current = {
      canMutateFolder,
      openCreateFolder: () => nameDialog.show({ mode: "create" }),
      openUploadPicker: () => fileInput.current?.click(),
      reload: () => {
        void load()
        transfers.refreshTransfers()
      },
      refreshTransfers: () => transfers.refreshTransfers(),
    }
  })

  useEffect(() => {
    if (!embedMode) return
    return getMobileBridge().on("chrome.action_trigger", (msg) => {
      if (msg.action_id === "drive.refresh") {
        driveActionHandlersRef.current.reload()
        return
      }
      if (msg.action_id === "drive.transfers_refresh") {
        driveActionHandlersRef.current.refreshTransfers()
        return
      }
      if (!driveActionHandlersRef.current.canMutateFolder) return
      if (msg.action_id === "drive.new_folder") {
        driveActionHandlersRef.current.openCreateFolder()
      } else if (msg.action_id === "drive.upload") {
        driveActionHandlersRef.current.openUploadPicker()
      }
    })
  }, [embedMode])

  const dropProps = writable && !filePage && activeTab === "files"
    ? {
        onDragEnter: (event: DragEvent) => {
          if (!isFileDrag(event)) return
          event.preventDefault()
          setDragDepth((depth) => depth + 1)
        },
        onDragOver: (event: DragEvent) => {
          if (!isFileDrag(event)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = "copy"
        },
        onDragLeave: (event: DragEvent) => {
          if (!isFileDrag(event)) return
          setDragDepth((depth) => Math.max(0, depth - 1))
        },
        onDrop: (event: DragEvent) => {
          if (!isFileDrag(event)) return
          event.preventDefault()
          setDragDepth(0)
          const incoming = extractIncomingFromDataTransfer(event.dataTransfer)
          if (!incoming.length) return
          void classifyIncomingAttachments(incoming, { isLocalDevice: false }).then((classified) => {
            const rejectedFolders: string[] = []
            const files: File[] = []
            for (const entry of classified) {
              if (entry.kind === "reject_folder") rejectedFolders.push(entry.name)
              else if (entry.kind === "upload") files.push(entry.file)
            }
            if (rejectedFolders.length === 1) {
              hostUi.toast(t("attach.folderNotSupported", { name: rejectedFolders[0]! }), "danger")
            } else if (rejectedFolders.length > 1) {
              hostUi.toast(t("attach.foldersNotSupported", { count: rejectedFolders.length }), "danger")
            }
            if (files.length > 0) startUploads(files)
          })
        },
      }
    : {}

  const uploadButton = (variant: "default" | "outline") => (
    <Button variant={variant} size="sm" onClick={() => fileInput.current?.click()}>
      <UploadIcon className="size-4" />
      {t("drive.upload")}
    </Button>
  )

  let body: ReactNode
  if (enabled === false) {
    body = <EmptyState icon={CloudOffIcon} title={t("drive.disabledTitle")} description={t("drive.disabledDesc")} />
  } else if (loadError) {
    body =
      loadError instanceof ControlApiError && MISSING_FOLDER.has(loadError.code) ? (
        <EmptyState
          icon={FolderXIcon}
          title={t("drive.notFoundTitle")}
          description={t("drive.notFoundDesc")}
          action={
            <Button variant="outline" size="sm" onClick={() => onNavigate(DRIVE_ROOT)}>
              {t("drive.backToRoot")}
            </Button>
          }
        />
      ) : (
        <EmptyState
          icon={CircleAlertIcon}
          title={t("drive.loadFailed")}
          description={driveErrorMessage(loadError, t)}
          action={
            <Button variant="outline" size="sm" onClick={() => void load()}>
              {t("common.refresh")}
            </Button>
          }
        />
      )
  } else if (filePage && openFile) {
    body = (
      <DriveFilePage row={openFile} now={current?.at ?? 0} handlers={handlers} onPreview={() => setPreviewing(openFile.id)} />
    )
  } else if (filePage && fileMissing) {
    body = (
      <EmptyState
        icon={FileXIcon}
        title={t("drive.fileNotFoundTitle")}
        description={t("drive.notFoundDesc")}
        action={
          <Button variant="outline" size="sm" onClick={() => onNavigate(path)}>
            {t("drive.backToFolder")}
          </Button>
        }
      />
    )
  } else if (filePage && fileLoadError) {
    body = (
      <EmptyState
        icon={CircleAlertIcon}
        title={t("drive.fileLoadFailedTitle")}
        description={driveErrorMessage(fileLoadError, t)}
        action={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFetched(null)
                setFileRetryNonce((n) => n + 1)
              }}
            >
              {t("wb.retry")}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => onNavigate(path)}>
              {t("drive.backToFolder")}
            </Button>
          </div>
        }
      />
    )
  } else if (!listing || filePage) {
    body = (
      <div className="flex flex-col gap-2 py-2" aria-busy="true" aria-label={t("common.loading")}>
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="my-1.5 h-9 w-full rounded-xl" />
        ))}
      </div>
    )
  } else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={FolderOpenIcon}
        title={path === DRIVE_ROOT ? t("drive.rootEmptyTitle") : t("drive.emptyTitle")}
        description={
          isOrchesPath(path)
            ? t("drive.emptyOrches")
            : path === DRIVE_ROOT
              ? t("drive.rootEmptyDesc")
              : t("drive.emptyDesc")
        }
        action={!embedMode && writable ? uploadButton("outline") : undefined}
      />
    )
  } else {
    body = (
      <div className="flex flex-col gap-3">
        <DriveEntryList
          rows={rows}
          now={current?.at ?? 0}
          onOpenFile={(row) => onOpenFile(path, row.id)}
          handlers={handlers}
        />
        {listing.files.length < listing.total_files && (
          <div className="flex items-center gap-3 px-2">
            <p className="text-xs text-muted-foreground">
              {t("drive.moreFiles", { shown: listing.files.length, total: listing.total_files })}
            </p>
            <Button variant="ghost" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore && <LoaderCircleIcon className="size-3.5 animate-spin" />}
              {t("drive.showMore")}
            </Button>
          </div>
        )}
      </div>
    )
  }

  const renaming = nameDialog.subject?.mode === "rename" ? nameDialog.subject.row : null

  return (
    <PageContainer
      className={cn("min-h-full", embedMode ? "px-0 py-0 sm:px-0 md:px-0" : "pt-20")}
      {...dropProps}
    >
      <PageHeader
        title={t("drive.title")}
        description={t("drive.description")}
        actions={
          enabled ? (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("common.refresh")}
                disabled={loading}
                onClick={() => {
                  clearDrivePreviewCache()
                  void load()
                }}
              >
                <RefreshCwIcon className={cn("size-4", loading && "animate-spin")} />
              </Button>
              {!embedMode && writable && !filePage && activeTab === "files" && (
                <>
                  <Button variant="outline" size="sm" onClick={() => nameDialog.show({ mode: "create" })}>
                    <FolderPlusIcon className="size-4" />
                    {t("drive.newFolder")}
                  </Button>
                  {uploadButton("default")}
                </>
              )}
            </>
          ) : undefined
        }
      >
        {quota?.enabled && <DriveUsage quota={quota} className="mt-4 w-80 max-w-full" />}
      </PageHeader>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          startUploads(Array.from(event.target.files ?? []))
          event.target.value = ""
        }}
      />

      {enabled === false ? (
        body
      ) : (
        <Tabs value={activeTab} onValueChange={handleTabChange} className="flex-1">
          <TabsList variant="pill" scrollable aria-label={t("drive.title")}>
            <TabsTrigger value="files">{t("drive.tabFiles")}</TabsTrigger>
            <TabsTrigger value="transfers">
              <span>{t("drive.tabTransfers")}</span>
              {transfers.activeCount > 0 && (
                <span className="ml-0.5 inline-flex min-w-5 items-center justify-center rounded-full bg-foreground/10 px-1.5 text-xs tabular-nums text-foreground">
                  {transfers.activeCount}
                </span>
              )}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="files" className="mt-4">
            <section aria-label={folderLabel} className="relative flex flex-col gap-1">
              <div className="-ml-2 flex min-h-11 min-w-0 items-center gap-1 border-b border-border pb-2">
                <DriveBreadcrumbs
                  path={path}
                  leaf={filePage ? (openFile ? driveRowLabel(openFile, t) : "") : undefined}
                  onNavigate={onNavigate}
                  className="min-w-0 flex-1"
                />
                {listing && !filePage && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("drive.copyFolderRef")}
                    title={listing.ref}
                    onClick={() => void copyRef(listing.ref)}
                  >
                    <LinkIcon className="size-4" />
                  </Button>
                )}
              </div>
              {enabled && !filePage && isOrchesPath(path) && <Notice icon={<FolderSyncIcon />}>{t("drive.orchesNotice")}</Notice>}
              {body}
              {dragDepth > 0 && (
                <div className="pointer-events-none absolute -inset-3 z-10 flex items-center justify-center rounded-card border-2 border-dashed border-border-strong bg-background/85 px-6 text-center text-sm font-medium text-foreground">
                  {t("drive.dropHere", { folder: folderLabel })}
                </div>
              )}
            </section>
          </TabsContent>

          <TabsContent value="transfers" className="mt-4">
            <DriveTransfersPanel onOpenFile={onOpenFile} />
          </TabsContent>
        </Tabs>
      )}

      <Dialog
        open={openFile !== null && previewing === openFile.id}
        onOpenChange={(open) => {
          if (!open) setPreviewing(null)
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="flex h-[min(48rem,calc(100dvh-4rem))] w-[calc(100%-2rem)] max-w-3xl flex-col p-5 sm:max-w-3xl"
        >
          {openFile && (
            <>
              <DialogTitle className="sr-only">{driveRowLabel(openFile, t)}</DialogTitle>
              <DialogDescription className="sr-only">{openFile.path}</DialogDescription>
              <DrivePreview
                row={openFile}
                now={current?.at ?? 0}
                handlers={handlers}
                className="flex-1"
                trailing={
                  <DialogClose render={<Button variant="ghost" size="icon-xs" aria-label={t("common.close")} />}>
                    <XIcon className="size-3.5" />
                  </DialogClose>
                }
              />
            </>
          )}
        </DialogContent>
      </Dialog>

      <DriveNameDialog
        key={`name-${nameDialog.key}`}
        open={nameDialog.open}
        onOpenChange={(open) => {
          if (!open) nameDialog.hide()
        }}
        title={renaming ? t("drive.renameTitle") : t("drive.newFolderTitle")}
        description={renaming ? undefined : t("drive.newFolderIn", { folder: folderLabel })}
        label={renaming ? t("drive.newName") : t("drive.folderName")}
        submitLabel={renaming ? t("drive.renameSubmit") : t("common.create")}
        initialName={renaming?.name ?? ""}
        selectStem={renaming?.kind === "file"}
        onSubmit={submitName}
      />

      <DriveMoveDialog
        key={`move-${moveDialog.key}`}
        row={moveDialog.subject}
        open={moveDialog.open}
        onOpenChange={(open) => {
          if (!open) moveDialog.hide()
        }}
        onMoved={(folder) => {
          const moved = moveDialog.subject
          moveDialog.hide()
          if (moved?.kind === "file" && moved.id === file) onOpenFile(folder, moved.id)
          hostUi.toast(
            t("drive.moved", { folder: driveFolderLabel(folder, driveBasename(folder), t) }),
            "success",
          )
          void load()
        }}
      />

      <DriveShareLinkDialog
        key={`share-link-${shareLinkDialog.key}`}
        row={shareLinkDialog.subject}
        open={shareLinkDialog.open}
        onOpenChange={(open) => {
          if (!open) shareLinkDialog.hide()
        }}
      />

      <ConfirmDialog
        open={deleteDialog.open}
        onOpenChange={(open) => {
          if (!open && !deleting) deleteDialog.hide()
        }}
        title={
          toDelete?.kind === "folder"
            ? t("drive.deleteFolderTitle", { name: deleteName })
            : t("drive.deleteFileTitle", { name: deleteName })
        }
        description={toDelete?.kind === "folder" ? t("drive.deleteFolderDesc") : t("drive.deleteFileDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={deleting}
        onConfirm={() => void confirmDelete()}
      >
        {deleteNote && <p className="text-sm text-muted-foreground">{deleteNote}</p>}
      </ConfirmDialog>
    </PageContainer>
  )
}
