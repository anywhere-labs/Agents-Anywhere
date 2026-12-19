"use client"

// The composer's attachments (client-experience-proposal §3): picked, pasted or dropped files become chips above the
// input. Limits are checked right away (device RPC cap, drive max file size and remaining quota). In an existing
// conversation each file starts uploading as soon as it is added; on the new-conversation page they wait until the
// conversation exists (`upload(sessionId)`). Chips show a thumbnail or icon, name, progress or size, and why one
// cannot go.
import { useCallback, useEffect, useRef, useState } from "react"
import type * as React from "react"
import { CircleAlertIcon, CopyIcon, FileTextIcon, FolderIcon, LoaderCircleIcon, Trash2Icon, UploadIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useWorkbench } from "@/lib/state/workbench-context"
import {
  completeDriveUpload,
  createDriveUpload,
  deleteDriveFile,
  fetchDriveDownloadUrl,
  reportDriveUploadProgress,
} from "@/lib/api/control-http"
import {
  classifyIncomingAttachments,
  extractIncomingFromDataTransfer,
  extractIncomingFromFiles,
  isImageAttachmentFile,
  isIncomingFileItemList,
  type IncomingFileItem,
} from "@/lib/attachments/incoming"
import { rememberPreview, sentPreview } from "@/lib/attachments/previews"
import {
  MAX_ATTACHMENTS,
  planTransfer,
  rpcCap,
  TransferError,
  transferAttachment,
  type AttachmentRef,
  type TransferPorts,
  type TransferRoute,
} from "@/lib/attachments/transfer"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, DriveQuotaView } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { formatSize } from "@/lib/workbench/time"
import { tildePath } from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export interface Draft {
  id: string
  file: File
  image: boolean
  isDirectory?: boolean
  preview?: string
  route: TransferRoute
  status: "waiting" | "reading" | "uploading" | "saving" | "ready" | "error"
  sent: number
  error?: string
  ref?: AttachmentRef
}

export interface DraftAttachments {
  items: Draft[]
  add: (files: File[] | IncomingFileItem[]) => void
  /** Attach an existing file or folder path on the device directly as an AAP `file_ref` (no upload). */
  addFileRef: (path: string, name?: string, size?: number, opts?: { isDirectory?: boolean }) => void
  remove: (id: string) => void
  /** Drop these chips (the ones just sent), or all of them. Chips added while a send was in flight stay. */
  clear: (ids?: string[]) => void
  /** Put back attachments already saved on the device (editing a queued message): ready chips, nothing re-sent. */
  restore: (refs: AttachmentRef[]) => void
  /** Upload whatever has not gone yet; null when one could not (its chip says why). */
  upload: (sessionId: string) => Promise<AttachmentRef[] | null>
  blocked: boolean
  busy: boolean
}

/** Tunnel + control-plane calls the transfer needs, for one device (works offline for local RPC attachments). */
export function useTransferPorts(
  manager: DeviceTunnelManager | null,
  device: TunnelDevice | null
): TransferPorts | null {
  const { activeAccount, devices, getFreshAccessToken } = useWorkbench()
  const serverUrl = activeAccount?.serverUrl
  if (!manager || !device) return null
  const deviceName = devices.find((d) => d.id === device.id)?.name ?? null
  return {
    saveAttachment: (payload, options) => manager.saveAttachment(device, payload, options),
    fetchDriveFile: (payload, options) => manager.fetchDriveFile(device, payload, options),
    ...(serverUrl
      ? {
          createUpload: async (payload) =>
            createDriveUpload(serverUrl, await getFreshAccessToken(), {
              ...payload,
              source_kind: payload.source_kind ?? "attachment",
              source_device_id: payload.source_device_id ?? device.id,
              ...(deviceName ? { source_device_name: payload.source_device_name ?? deviceName } : {}),
            }),
          reportProgress: async (fileId, payload) =>
            reportDriveUploadProgress(serverUrl, await getFreshAccessToken(), fileId, payload),
          completeUpload: async (fileId, etag) => completeDriveUpload(serverUrl, await getFreshAccessToken(), fileId, etag),
          createDownload: async (fileId) => fetchDriveDownloadUrl(serverUrl, await getFreshAccessToken(), fileId),
          deleteUpload: async (fileId, opts) => deleteDriveFile(serverUrl, await getFreshAccessToken(), fileId, opts),
        }
      : {}),
  }
}

const MAX_CACHED_DRAFT_KEYS = 24

/**
 * Per-session in-memory draft attachment cache keyed by `draftKey` (e.g. `${deviceId}:${sessionId}`).
 * Preserves placed attachments, ready `AttachmentRef`s, and `blob:` thumbnails when switching between
 * conversations (and lets in-flight uploads finish into their originating session's cache entry instead
 * of aborting or leaking into the newly selected session).
 */
const draftCacheByKey = new Map<string, Draft[]>()
const draftCacheListeners = new Map<string, Set<() => void>>()
const sharedLiveUploads = new Map<string, Promise<AttachmentRef | null>>()
const sharedUploadControllers = new Map<string, AbortController>()

function notifyDraftKey(key: string): void {
  const subs = draftCacheListeners.get(key)
  if (!subs) return
  for (const fn of [...subs]) fn()
}

function readCachedDrafts(key?: string): Draft[] {
  if (!key) return []
  return draftCacheByKey.get(key) ?? []
}

function writeCachedDrafts(key: string | undefined, next: Draft[]): void {
  if (!key) return
  if (next.length === 0) {
    draftCacheByKey.delete(key)
  } else {
    if (draftCacheByKey.has(key)) draftCacheByKey.delete(key)
    draftCacheByKey.set(key, next)
    if (draftCacheByKey.size > MAX_CACHED_DRAFT_KEYS) {
      const oldestKey = draftCacheByKey.keys().next().value
      if (oldestKey !== undefined && oldestKey !== key) {
        const evicted = draftCacheByKey.get(oldestKey) ?? []
        draftCacheByKey.delete(oldestKey)
        for (const d of evicted) {
          if (d.preview && !d.ref) URL.revokeObjectURL(d.preview)
        }
      }
    }
  }
  notifyDraftKey(key)
}

export function clearCachedDraftAttachments(draftKey?: string): void {
  if (draftKey) {
    const existing = draftCacheByKey.get(draftKey) ?? []
    draftCacheByKey.delete(draftKey)
    for (const d of existing) {
      if (d.preview && !d.ref) URL.revokeObjectURL(d.preview)
    }
    notifyDraftKey(draftKey)
    return
  }
  for (const list of draftCacheByKey.values()) {
    for (const d of list) {
      if (d.preview && !d.ref) URL.revokeObjectURL(d.preview)
    }
  }
  draftCacheByKey.clear()
}

export function useDraftAttachments(opts: {
  ports: TransferPorts | null
  /** Stable per-conversation cache key (e.g. `${deviceId}:${sessionId}`) so switching sessions preserves attachments. */
  draftKey?: string
  /** Upload on add when the conversation exists. */
  sessionId?: string
  /** Optional conversation cwd so Connector saves attachments inside `<cwd>/.agents-anywhere/attachments/`. */
  cwd?: string
  /** True when targeting this Desktop machine's own local device (folders & non-image local files auto-ref paths). */
  isLocalDevice?: boolean
  encrypted: boolean
  rpcMaxBytes?: number | null
  quota?: DriveQuotaView | null
}): DraftAttachments {
  const { t } = useI18n()
  const draftKey = opts.draftKey
  const [state, setState] = useState<{ key: string | undefined; items: Draft[] }>(() => ({
    key: draftKey,
    items: readCachedDrafts(draftKey),
  }))
  const items = state.key === draftKey ? state.items : readCachedDrafts(draftKey)
  if (state.key !== draftKey) {
    setState({ key: draftKey, items })
  }
  const draftKeyRef = useRef(draftKey)
  draftKeyRef.current = draftKey
  const itemsRef = useRef(items)
  itemsRef.current = items
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    if (!draftKey) return
    const sync = () => {
      const latest = readCachedDrafts(draftKey)
      itemsRef.current = latest
      setState({ key: draftKey, items: latest })
    }
    let subs = draftCacheListeners.get(draftKey)
    if (!subs) {
      subs = new Set()
      draftCacheListeners.set(draftKey, subs)
    }
    subs.add(sync)
    return () => {
      subs?.delete(sync)
      if (subs && subs.size === 0) draftCacheListeners.delete(draftKey)
    }
  }, [draftKey])
  const localLive = useRef(new Map<string, Promise<AttachmentRef | null>>())
  const localControllers = useRef(new Map<string, AbortController>())
  const liveMapFor = (key: string | undefined) => (key ? sharedLiveUploads : localLive.current)
  const ctrlMapFor = (key: string | undefined) => (key ? sharedUploadControllers : localControllers.current)
  const optsRef = useRef(opts)
  useEffect(() => {
    optsRef.current = opts
  })
  const limitText = formatSize(rpcCap({ rpcMaxBytes: opts.rpcMaxBytes, quota: opts.quota }))

  const updateKeyedItems = useCallback(
    (targetKey: string | undefined, updater: (prev: Draft[]) => Draft[]) => {
      if (targetKey) {
        const next = updater(readCachedDrafts(targetKey))
        writeCachedDrafts(targetKey, next)
        if (draftKeyRef.current === targetKey) {
          itemsRef.current = next
          setState({ key: targetKey, items: next })
        }
        return
      }
      setState((cur) => {
        const next = updater(cur.items)
        itemsRef.current = next
        return { key: cur.key, items: next }
      })
    },
    []
  )

  const setForKey = useCallback(
    (targetKey: string | undefined, id: string, patch: Partial<Draft>) => {
      updateKeyedItems(targetKey, (all) => all.map((x) => (x.id === id ? { ...x, ...patch } : x)))
    },
    [updateKeyedItems]
  )

  const uploadOne = useCallback(
    (
      d: Draft,
      sessionId: string,
      targetKey: string | undefined = draftKeyRef.current,
      transferCtx?: { ports: TransferPorts | null; encrypted: boolean; cwd?: string }
    ): Promise<AttachmentRef | null> => {
      const liveMap = liveMapFor(targetKey)
      const ctrlMap = ctrlMapFor(targetKey)
      const running = liveMap.get(d.id)
      if (running) return running
      if (d.ref) return Promise.resolve(d.ref)
      if (d.route.kind === "reject") return Promise.resolve(null)
      const route = d.route
      const controller = new AbortController()
      ctrlMap.set(d.id, controller)
      const { ports, encrypted, cwd } = transferCtx ?? optsRef.current
      const job = (async () => {
        if (!ports) {
          setForKey(targetKey, d.id, { status: "error", error: t("composer.placeholderOffline") })
          return null
        }
        setForKey(targetKey, d.id, { status: "reading", sent: 0, error: undefined })
        try {
          const ref = await transferAttachment(d.file, {
            route,
            sessionId,
            cwd,
            encrypted,
            ports,
            signal: controller.signal,
            onProgress: (p) => setForKey(targetKey, d.id, { status: p.phase, sent: p.sent }),
          })
          if (controller.signal.aborted) return null
          if (d.preview) rememberPreview(ref.path, d.preview)
          setForKey(targetKey, d.id, { status: "ready", sent: d.file.size, ref })
          return ref
        } catch (err) {
          if (controller.signal.aborted || (err instanceof TransferError && err.code === "aborted")) {
            return null
          }
          const message =
            err instanceof TransferError && err.code === "unimplemented"
              ? t("attach.unimplemented", { limit: limitText })
              : t("attach.failed", { error: err instanceof Error ? err.message : String(err) })
          setForKey(targetKey, d.id, { status: "error", error: message })
          return null
        } finally {
          liveMap.delete(d.id)
          if (ctrlMap.get(d.id) === controller) ctrlMap.delete(d.id)
        }
      })()
      liveMap.set(d.id, job)
      return job
    },
    [limitText, setForKey, t]
  )

  const addFileRef = useCallback(
    (path: string, name?: string, size = 0, fileRefOpts?: { isDirectory?: boolean }) => {
      const targetKey = draftKeyRef.current
      if (itemsRef.current.some((x) => x.ref?.isFileRef && x.ref.path === path)) return
      const activeCount = itemsRef.current.filter((x) => x.status !== "error").length
      if (activeCount >= MAX_ATTACHMENTS) {
        toast.error(t("attach.tooMany", { count: MAX_ATTACHMENTS }))
        return
      }
      const label = name || path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path
      const isDirectory = Boolean(fileRefOpts?.isDirectory)
      const ref: AttachmentRef = {
        path,
        name: label,
        mime: isDirectory ? "inode/directory" : "text/plain",
        size: isDirectory ? 0 : size,
        isFileRef: true,
        ...(isDirectory ? { isDirectory: true } : {}),
      }
      const nextDraft: Draft = {
        id: Math.random().toString(36).slice(2, 10),
        file: new File([], label, { type: ref.mime }),
        image: false,
        isDirectory,
        route: { kind: "rpc" },
        status: "ready",
        sent: ref.size,
        ref,
      }
      updateKeyedItems(targetKey, (all) => [...all, nextDraft])
    },
    [t, updateKeyedItems]
  )

  const add = useCallback(
    (input: File[] | IncomingFileItem[]) => {
      if (!input.length) return
      const targetKey = draftKeyRef.current
      const targetSessionId = optsRef.current.sessionId
      const capturedOpts = {
        ports: optsRef.current.ports,
        encrypted: optsRef.current.encrypted,
        cwd: optsRef.current.cwd,
        rpcMaxBytes: optsRef.current.rpcMaxBytes,
        quota: optsRef.current.quota,
        isLocalDevice: Boolean(optsRef.current.isLocalDevice),
      }
      const incoming: IncomingFileItem[] = isIncomingFileItemList(input)
        ? [...input]
        : extractIncomingFromFiles(input)

      void (async () => {
        const classified = await classifyIncomingAttachments(incoming, {
          isLocalDevice: capturedOpts.isLocalDevice,
        })
        if (!targetKey && !mountedRef.current) return

        const rejectedFolders: string[] = []
        const { rpcMaxBytes, quota, encrypted } = capturedOpts
        const sessionId = targetSessionId
        const existingItems = targetKey ? readCachedDrafts(targetKey) : itemsRef.current
        const existingRefPaths = new Set(
          existingItems
            .filter((x) => x.ref?.isFileRef)
            .map((x) => x.ref!.path)
        )
        let room = MAX_ATTACHMENTS - existingItems.filter((x) => x.status !== "error").length
        const added: Draft[] = []

        for (const entry of classified) {
          if (entry.kind === "reject_folder") {
            rejectedFolders.push(entry.name)
            continue
          }
          if (entry.kind === "file_ref") {
            if (existingRefPaths.has(entry.path)) continue
            existingRefPaths.add(entry.path)
            const id = Math.random().toString(36).slice(2, 10)
            if (room <= 0) {
              added.push({
                id,
                file: new File([], entry.name, { type: entry.isDirectory ? "inode/directory" : "text/plain" }),
                image: false,
                isDirectory: entry.isDirectory,
                route: { kind: "reject", reason: "empty" },
                status: "error",
                sent: 0,
                error: t("attach.tooMany", { count: MAX_ATTACHMENTS }),
              })
              continue
            }
            room -= 1
            const ref: AttachmentRef = {
              path: entry.path,
              name: entry.name,
              mime: entry.isDirectory ? "inode/directory" : "text/plain",
              size: entry.size,
              isFileRef: true,
              ...(entry.isDirectory ? { isDirectory: true } : {}),
            }
            added.push({
              id,
              file: new File([], entry.name, { type: ref.mime }),
              image: false,
              isDirectory: entry.isDirectory,
              route: { kind: "rpc" },
              status: "ready",
              sent: ref.size,
              ref,
            })
            continue
          }

          const file = entry.file
          const image = isImageAttachmentFile(file)
          const id = Math.random().toString(36).slice(2, 10)
          const preview = image ? URL.createObjectURL(file) : undefined
          const route = planTransfer(file.size, { rpcMaxBytes, quota, encrypted })
          const base = { id, file, image, preview, route, sent: 0 }
          if (room <= 0) {
            added.push({
              ...base,
              route: { kind: "reject", reason: "empty" } as TransferRoute,
              status: "error",
              error: t("attach.tooMany", { count: MAX_ATTACHMENTS }),
            })
            continue
          }
          if (route.kind === "reject") {
            const limit = route.limit != null ? formatSize(route.limit) : ""
            const error =
              route.reason === "empty"
                ? t("attach.empty")
                : route.reason === "drive_disabled"
                  ? t("attach.driveDisabled", { limit })
                  : route.reason === "too_large"
                    ? t("attach.tooLarge", { size: formatSize(file.size), limit })
                    : t("attach.quota", { limit })
            added.push({ ...base, status: "error", error })
            continue
          }
          room -= 1
          added.push({ ...base, status: "waiting" })
        }

        if (rejectedFolders.length === 1) {
          toast.error(t("attach.folderNotSupported", { name: rejectedFolders[0]! }))
        } else if (rejectedFolders.length > 1) {
          toast.error(t("attach.foldersNotSupported", { count: rejectedFolders.length }))
        }

        if (added.length === 0) return
        updateKeyedItems(targetKey, (all) => [...all, ...added])
        if (sessionId) {
          for (const d of added) {
            if (d.status === "waiting") {
              void uploadOne(d, sessionId, targetKey, {
                ports: capturedOpts.ports,
                encrypted: capturedOpts.encrypted,
                cwd: capturedOpts.cwd,
              })
            }
          }
        }
      })()
    },
    [t, updateKeyedItems, uploadOne]
  )

  const remove = useCallback(
    (id: string) => {
      const targetKey = draftKeyRef.current
      const ctrlMap = ctrlMapFor(targetKey)
      const ctrl = ctrlMap.get(id)
      if (ctrl) {
        ctrl.abort()
        ctrlMap.delete(id)
      }
      const d = itemsRef.current.find((x) => x.id === id)
      if (d?.preview && !d.ref) URL.revokeObjectURL(d.preview)
      updateKeyedItems(targetKey, (all) => all.filter((x) => x.id !== id))
    },
    [updateKeyedItems]
  )

  const clear = useCallback(
    (ids?: string[]) => {
      const targetKey = draftKeyRef.current
      const ctrlMap = ctrlMapFor(targetKey)
      const drop = ids ? new Set(ids) : null
      for (const d of itemsRef.current) {
        if (!drop || drop.has(d.id)) {
          const ctrl = ctrlMap.get(d.id)
          if (ctrl) {
            ctrl.abort()
            ctrlMap.delete(d.id)
          }
          if (d.preview && !d.ref) {
            URL.revokeObjectURL(d.preview)
          }
        }
      }
      updateKeyedItems(targetKey, (all) => (drop ? all.filter((x) => !drop.has(x.id)) : []))
    },
    [updateKeyedItems]
  )

  // Only abort & revoke unkeyed (ephemeral) drafts on unmount; keyed session drafts stay alive in cache
  // so switching conversations never invalidates placed attachments or kills background uploads.
  useEffect(() => {
    const activeControllers = localControllers.current
    return () => {
      if (draftKeyRef.current) return
      for (const ctrl of activeControllers.values()) ctrl.abort()
      activeControllers.clear()
      for (const d of itemsRef.current) {
        if (d.preview && !d.ref) URL.revokeObjectURL(d.preview)
      }
    }
  }, [])

  const restore = useCallback(
    (refs: AttachmentRef[]) => {
      const targetKey = draftKeyRef.current
      const back: Draft[] = refs.map((ref) => ({
        id: Math.random().toString(36).slice(2, 10),
        file: new File([], ref.name, { type: ref.mime }),
        image: ref.mime.startsWith("image/"),
        preview: ref.mime.startsWith("image/") ? (sentPreview(ref.path) ?? undefined) : undefined,
        route: { kind: "rpc" },
        status: "ready",
        sent: ref.size,
        ref,
      }))
      updateKeyedItems(targetKey, (all) => [...all, ...back])
    },
    [updateKeyedItems]
  )

  const upload = useCallback(
    async (sessionId: string): Promise<AttachmentRef[] | null> => {
      const all = itemsRef.current
      if (all.some((x) => x.status === "error")) return null
      const refs = await Promise.all(all.map((d) => uploadOne(d, sessionId)))
      // A chip removed while its file was still going is not attached.
      const still = new Set(itemsRef.current.map((x) => x.id))
      const kept = refs.filter((_, i) => still.has(all[i].id))
      return kept.every(Boolean) ? (kept as AttachmentRef[]) : null
    },
    [uploadOne]
  )

  return {
    items,
    add,
    addFileRef,
    remove,
    clear,
    restore,
    upload,
    blocked: items.some((x) => x.status === "error"),
    busy: items.some((x) => x.status === "reading" || x.status === "uploading" || x.status === "saving"),
  }
}

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024
const TEXT_PREVIEW_EXTENSIONS = new Set([
  "md",
  "markdown",
  "txt",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "csv",
  "tsv",
  "log",
  "html",
  "htm",
  "css",
  "scss",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "sql",
  "env",
  "ini",
  "cfg",
  "conf",
  "diff",
  "patch",
])

const TEXT_PREVIEW_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
])

/** Classifies whether a queued draft chip supports inline lightbox preview (image or bounded local text/code). */
export function classifyDraftPreview(
  draft: Pick<Draft, "preview" | "file" | "isDirectory" | "ref">
): "image" | "text" | null {
  if (draft.preview) return "image"
  if (draft.isDirectory || draft.ref?.isDirectory || draft.ref?.isFileRef) return null
  if (!draft.file || draft.file.size <= 0 || draft.file.size > MAX_TEXT_PREVIEW_BYTES) return null
  const mime = (draft.file.type || "").toLowerCase().split(";")[0]?.trim() ?? ""
  if (mime.startsWith("text/") || TEXT_PREVIEW_MIMES.has(mime)) return "text"
  const ext = draft.file.name.split(".").pop()?.toLowerCase() ?? ""
  if (ext && ext !== draft.file.name.toLowerCase() && TEXT_PREVIEW_EXTENSIONS.has(ext)) return "text"
  return null
}

/** The chips above the input. */
export function DraftChips({ drafts }: { drafts: DraftAttachments }) {
  const { t } = useI18n()
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [textState, setTextState] = useState<{
    id: string
    content: string | null
    loading: boolean
    error: string | null
  } | null>(null)
  const textReqRef = useRef(0)

  const activeDraft = previewId ? drafts.items.find((x) => x.id === previewId) ?? null : null
  const activeKind = activeDraft ? classifyDraftPreview(activeDraft) : null

  const openPreview = (draft: Draft, kind: "image" | "text") => {
    setPreviewId(draft.id)
    if (kind !== "text") {
      setTextState(null)
      return
    }
    const reqId = ++textReqRef.current
    setTextState({ id: draft.id, content: null, loading: true, error: null })
    void draft.file
      .text()
      .then((content) => {
        if (textReqRef.current !== reqId) return
        setTextState({ id: draft.id, content, loading: false, error: null })
      })
      .catch(() => {
        if (textReqRef.current !== reqId) return
        setTextState({ id: draft.id, content: null, loading: false, error: t("attach.previewFailed") })
      })
  }

  if (!drafts.items.length) return null
  const activeSize = activeDraft ? (activeDraft.ref?.size ?? activeDraft.file.size) : 0
  const activeTextState = activeDraft && textState?.id === activeDraft.id ? textState : null

  return (
    <>
      <div className="flex flex-wrap gap-1.5 px-1 pb-2">
        {drafts.items.map((d) => {
          const size = d.ref?.size ?? d.file.size
          const pct = size ? Math.min(100, Math.round((d.sent / size) * 100)) : 100
          const working = d.status === "reading" || d.status === "uploading" || d.status === "saving"
          const previewKind = classifyDraftPreview(d)
          const sub =
            d.status === "error"
              ? d.error
              : d.status === "reading"
                ? t("attach.reading")
                : d.status === "uploading"
                  ? t("attach.uploading", { percent: pct })
                  : d.status === "saving"
                    ? t("attach.saving")
                    : d.ref?.isFileRef
                      ? tildePath(d.ref.path)
                      : d.route.kind === "drive"
                        ? t("attach.viaDrive", { size: formatSize(size) })
                        : formatSize(size)
          const content = (
            <>
              {d.preview ? (
                <span className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={d.preview}
                    alt=""
                    className="size-full object-cover transition-transform duration-150 group-hover/preview:scale-[1.04]"
                  />
                </span>
              ) : (
                <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground">
                  {d.status === "error" ? (
                    <CircleAlertIcon className="size-4 text-destructive" />
                  ) : working ? (
                    <LoaderCircleIcon className="size-4 animate-spin" />
                  ) : d.isDirectory || d.ref?.isDirectory ? (
                    <FolderIcon className="size-4" />
                  ) : (
                    <FileTextIcon className="size-4" />
                  )}
                </span>
              )}
              <span className="flex min-w-0 flex-col leading-tight">
                <span className="truncate text-xs text-foreground">{d.file.name}</span>
                <span
                  className={cn(
                    "truncate text-xs tabular-nums",
                    d.status === "error" ? "text-destructive" : "text-muted-foreground"
                  )}
                >
                  {sub}
                </span>
              </span>
            </>
          )
          return (
            <div
              key={d.id}
              title={d.status === "error" ? d.error : d.ref?.isFileRef ? d.ref.path : d.file.name}
              data-state={d.status}
              className={cn(
                "relative flex h-11 max-w-72 min-w-0 items-center gap-1 overflow-hidden rounded-xl bg-card py-1.5 pr-1 pl-2 transition-colors",
                previewKind !== null && "hover:bg-surface-hover/80",
                d.status === "error" && "bg-destructive/10"
              )}
            >
              {previewKind !== null ? (
                <button
                  type="button"
                  data-slot="draft-chip-preview"
                  aria-label={t("attach.preview", { name: d.file.name })}
                  onClick={() => openPreview(d, previewKind)}
                  className="group/preview flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
                >
                  {content}
                </button>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2">{content}</div>
              )}
              <button
                type="button"
                aria-label={t("attach.remove", { name: d.file.name })}
                className="ml-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                onClick={() => {
                  if (previewId === d.id) setPreviewId(null)
                  drafts.remove(d.id)
                }}
              >
                <XIcon className="size-3.5" />
              </button>
              {d.status === "uploading" && (
                <span
                  className="absolute inset-x-0 bottom-0 h-0.5 bg-foreground/60 transition-[width]"
                  style={{ width: `${pct}%` }}
                />
              )}
            </div>
          )
        })}
      </div>

      <Dialog
        open={Boolean(activeDraft && activeKind)}
        onOpenChange={(open) => {
          if (!open) setPreviewId(null)
        }}
      >
        {activeDraft && activeKind === "image" && activeDraft.preview && (
          <DialogContent
            showCloseButton={false}
            className="flex max-h-[calc(100dvh-2rem)] w-[min(92vw,64rem)] max-w-[min(92vw,64rem)] flex-col gap-2 overflow-hidden p-2 sm:max-w-[min(92vw,64rem)]"
          >
            <DialogTitle className="sr-only">{activeDraft.file.name}</DialogTitle>
            <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-[calc(var(--radius-card)-0.5rem)] bg-background/40">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={activeDraft.preview}
                alt={activeDraft.file.name}
                className="block h-auto max-h-[calc(80dvh-3.5rem)] w-auto max-w-full object-contain"
              />
              <DialogClose
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("common.close")}
                    className="absolute top-2 right-2 z-10 rounded-full bg-popover/85 text-foreground shadow-sm ring-1 ring-border/60 backdrop-blur-md hover:bg-popover pointer-coarse:size-10"
                  />
                }
              >
                <XIcon />
              </DialogClose>
            </div>
            <div className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-2 pb-1 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate tabular-nums">
                {activeDraft.file.name} · {formatSize(activeSize)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  const id = activeDraft.id
                  setPreviewId(null)
                  drafts.remove(id)
                }}
                className="shrink-0 text-muted-foreground hover:text-destructive"
              >
                <Trash2Icon className="size-3.5" />
                {t("common.delete")}
              </Button>
            </div>
          </DialogContent>
        )}

        {activeDraft && activeKind === "text" && (
          <DialogContent
            showCloseButton={false}
            className="flex max-h-[calc(100dvh-2rem)] w-[min(92vw,52rem)] max-w-[min(92vw,52rem)] flex-col gap-2 overflow-hidden p-3 sm:max-w-[min(92vw,52rem)]"
          >
            <div className="flex min-w-0 items-center justify-between gap-2 px-1">
              <DialogTitle className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {activeDraft.file.name}
              </DialogTitle>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {formatSize(activeSize)}
              </span>
              {activeTextState?.content !== null && activeTextState?.content !== undefined && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("common.copy")}
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(activeTextState.content ?? "")
                      .then(() => toast.success(t("common.copied")))
                      .catch(() => toast.error(t("common.copyFailed")))
                  }}
                >
                  <CopyIcon className="size-3.5" />
                </Button>
              )}
              <DialogClose
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("common.close")}
                    className="rounded-full"
                  />
                }
              >
                <XIcon className="size-4" />
              </DialogClose>
            </div>
            <div className="min-h-0 flex-1 overflow-auto rounded-[calc(var(--radius-card)-0.75rem)] border border-border/60 bg-background/60 p-3.5">
              {activeTextState?.loading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                  <LoaderCircleIcon className="size-4 animate-spin" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : activeTextState?.error ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-destructive">
                  <CircleAlertIcon className="size-4" />
                  <span>{activeTextState.error}</span>
                </div>
              ) : (
                <pre className="font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">
                  {activeTextState?.content ?? ""}
                </pre>
              )}
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  )
}

/**
 * Files dropped anywhere on a page (ChatGPT, Claude.ai): `handlers` go on the area, `over` drives the overlay. A drop
 * the composer already took (it calls preventDefault) is not added twice.
 */
export function useDropZone(onFiles: (items: IncomingFileItem[]) => void, enabled: boolean) {
  const [over, setOver] = useState(false)
  const handlers = {
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      if (!enabled || !e.dataTransfer.types.includes("Files")) return
      e.preventDefault()
      e.dataTransfer.dropEffect = "copy"
      if (!over) setOver(true)
    },
    onDragLeave: (e: React.DragEvent<HTMLElement>) => {
      const next = e.relatedTarget as Node | null
      if (next && e.currentTarget.contains(next)) return
      setOver(false)
    },
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      setOver(false)
      if (e.defaultPrevented || !enabled) return
      const incoming = extractIncomingFromDataTransfer(e.dataTransfer)
      if (!incoming.length) return
      e.preventDefault()
      onFiles(incoming)
    },
  }
  return { over: over && enabled, handlers }
}

/** "Drop files to attach" over the page while files are dragged across it. */
export function DropOverlay({ show }: { show: boolean }) {
  const { t } = useI18n()
  if (!show) return null
  return (
    <div className="pointer-events-none absolute inset-2 z-40 flex flex-col items-center justify-center gap-2 rounded-card bg-background/85 ring-2 ring-ring/30 backdrop-blur-sm ring-inset">
      <UploadIcon className="size-6 text-muted-foreground" />
      <p className="text-sm font-medium text-foreground">{t("attach.dropTitle")}</p>
      <p className="text-xs text-muted-foreground">{t("attach.dropHint")}</p>
    </div>
  )
}
