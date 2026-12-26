"use client"

// Account-wide Cloud Drive transfer queue (persists across workbench routes and syncs across
// tabs, devices, large chat attachments, and Orches/MCP transfers via `/drive/transfers` + SSE):
//   - Browser file uploads (from `/drive` Upload button or drag-and-drop)
//   - Remote/local device file uploads (from `FileBrowser` / `FilePreview` / Git diff → Cloud Drive)
//   - Large conversation attachments (routed through `/Transfers`)
//   - Orches / MCP `save_to_drive` transfers from any connected device
//
// Device uploads prefer direct streaming from Connector to Cloud Drive (`Device/fs_stat` + `Device/push_drive_file`)
// with 1-second progress reporting from Connector to `POST /drive/uploads/:fileId/progress` so files up to the
// account's full Cloud Drive limit (default 2 GiB) bypass browser memory while still showing real-time progress.
// Older Connectors without `push_drive_file` fall back to chunked tunnel reads (4 MiB slices, up to 256 MiB).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { driveErrorMessage, driveUploadRejection } from "@/components/drive/drive-labels"
import { useI18n } from "@/components/i18n-provider"
import { ControlApiError } from "@/lib/api/control-http"
import { createHostDriveTransfersClient } from "@/lib/api/host-http-client"
import { computeDeviceDriveTimeoutMs, TransferError } from "@/lib/attachments/transfer"
import { planDriveUpload } from "@/lib/drive/entries"
import { DRIVE_ROOT } from "@/lib/drive/paths"
import { uploadBytesToDrive, uploadToDrive } from "@/lib/drive/upload"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import {
  useHostBound,
  useHostCapability,
  useHostHttp,
  useHostMirror,
  useHostTunnelManager,
  useHostUi,
} from "@/lib/kernel"
import type {
  DeviceRecord,
  DriveFileView,
  DriveQuotaView,
  DriveTransferApiStatus,
  DriveTransferSourceKind,
  DriveTransferTaskView,
  ReadFileResult,
} from "@/lib/types/v3"
import { invalidateDriveQuota, useDriveQuota } from "@/lib/workbench/device-info"
import { formatSize } from "@/lib/workbench/time"

export type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export type DriveTransferStatus = "queued" | "reading" | "uploading" | "done" | "failed" | "cancelled"

export interface DriveTransferTask {
  id: string
  name: string
  /** True when the upload is end-to-end encrypted (`ephemeral_key` / `account_dek`) and has no server-side plaintext name. */
  encrypted?: boolean
  folder: string
  size: number
  transferred: number
  bytesPerSecond?: number
  status: DriveTransferStatus
  sourceKind: DriveTransferSourceKind
  sourceDeviceId?: string
  sourceDeviceName?: string
  sourcePath?: string
  /** True when the device streams straight to Cloud Drive S3 (`Device/push_drive_file`). */
  directStream?: boolean
  /** True when this task originated in another tab/device/Orches/attachment flow rather than this tab's local queue. */
  fromRemote?: boolean
  /** Whether the Cancel action is available from this client (defaults to true for local active tasks). */
  canCancel?: boolean
  /** Whether the Retry action is available from this client (defaults to true for local failed/cancelled tasks). */
  canRetry?: boolean
  fileId?: string
  drivePath?: string
  error?: string
  createdAt: number
  completedAt?: number
}

type TransferJob =
  | {
      id: string
      kind: "browser"
      file: File
      folder: string
    }
  | {
      id: string
      kind: "device"
      device: TunnelDevice
      deviceName: string
      path: string
      name: string
      size: number
      folder: string
    }

const LEGACY_DEVICE_SLICE_BYTES = 4 * 1024 * 1024
/** Fallback cap only used when an older Connector lacks `Device/push_drive_file` direct streaming. */
export const LEGACY_DEVICE_DRIVE_UPLOAD_MAX = 256 * 1024 * 1024
/** Backwards-compatible alias for tests/callers inspecting the legacy tunnel-slice cap. */
export const DEVICE_DRIVE_UPLOAD_MAX = LEGACY_DEVICE_DRIVE_UPLOAD_MAX

const DEVICE_STAT_TIMEOUT_MS = 120_000
const SSE_INITIAL_RETRY_MS = 1_500
const SSE_MAX_RETRY_MS = 15_000
const FALLBACK_POLL_INTERVAL_MS = 1_000

/** Bounded RPC deadline for `Device/push_drive_file` (2 min min, +2s/MiB, 30 min max). */
export const computeDevicePushTimeoutMs = computeDeviceDriveTimeoutMs

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  json: "application/json",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  ts: "text/typescript",
  xml: "application/xml",
  zip: "application/zip",
  gz: "application/gzip",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
}

function guessMime(name: string): string {
  const ext = (name.split(".").pop() ?? "").toLowerCase()
  return MIME_BY_EXT[ext] ?? "application/octet-stream"
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function resultBytes(r: ReadFileResult): Uint8Array {
  return r.encoding === "base64" ? base64ToBytes(r.content) : new TextEncoder().encode(r.content)
}

function concatBytes(parts: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (parts.length === 1 && parts[0]!.byteLength === totalLength) return parts[0]!
  const out = new Uint8Array(totalLength)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export function isActiveTransferStatus(status: DriveTransferStatus): boolean {
  return status === "queued" || status === "reading" || status === "uploading"
}

export function mapRemoteTransferStatus(status: DriveTransferApiStatus): DriveTransferStatus {
  switch (status) {
    case "hashing":
      return "reading"
    case "uploading":
    case "completing":
      return "uploading"
    case "done":
      return "done"
    case "failed":
      return "failed"
    case "cancelled":
      return "cancelled"
  }
}

export function remoteViewToTransferTask(view: DriveTransferTaskView): DriveTransferTask {
  return {
    id: `remote:${view.file_id}`,
    name: view.name ?? "",
    encrypted: view.encrypted,
    folder: view.folder || DRIVE_ROOT,
    size: view.size_bytes,
    transferred: view.transferred_bytes,
    bytesPerSecond: view.bytes_per_second ?? undefined,
    status: mapRemoteTransferStatus(view.status),
    sourceKind: view.source_kind,
    sourceDeviceId: view.source_device_id ?? undefined,
    sourceDeviceName: view.source_device_name ?? undefined,
    sourcePath: view.source_path ?? undefined,
    directStream: view.source_kind === "device" || view.source_kind === "mcp",
    fromRemote: true,
    canCancel: false,
    canRetry: false,
    fileId: view.file_id,
    drivePath: view.drive_path ?? undefined,
    error: view.error ?? undefined,
    createdAt: view.created_at_ms,
    completedAt: view.completed_at_ms ?? undefined,
  }
}

/**
 * Pure merge & deduplication of local tab tasks and server-tracked cross-source transfers.
 * - Matches local tasks to server ledger entries by `fileId` so there are never duplicate rows.
 * - Hydrates live 1-second server progress (bytes + speed) onto local `directStream` device uploads.
 * - Orders active tasks first (newest first), followed by completed/terminal history (most recent first).
 */
export function mergeDriveTransferTasks(
  localTasks: readonly DriveTransferTask[],
  remoteTasks: ReadonlyMap<string, DriveTransferTaskView> | readonly DriveTransferTaskView[]
): DriveTransferTask[] {
  const remoteByFileId = new Map<string, DriveTransferTaskView>()
  if (Array.isArray(remoteTasks)) {
    for (const v of remoteTasks) remoteByFileId.set(v.file_id, v)
  } else {
    for (const [k, v] of remoteTasks as ReadonlyMap<string, DriveTransferTaskView>) {
      remoteByFileId.set(k, v)
    }
  }

  const claimedFileIds = new Set<string>()
  const merged: DriveTransferTask[] = []

  for (const local of localTasks) {
    const remote = local.fileId ? remoteByFileId.get(local.fileId) : undefined
    if (remote && local.fileId) {
      claimedFileIds.add(local.fileId)
      const localActive = isActiveTransferStatus(local.status)
      const remoteStatus = mapRemoteTransferStatus(remote.status)
      const remoteActive = isActiveTransferStatus(remoteStatus)
      const nextTransferred =
        localActive && local.directStream && remoteActive
          ? Math.max(local.transferred, remote.transferred_bytes)
          : local.transferred
      const nextSize = remote.size_bytes > 0 ? remote.size_bytes : local.size
      const nextSpeed =
        localActive && remote.bytes_per_second != null
          ? remote.bytes_per_second
          : local.bytesPerSecond
      merged.push({
        ...local,
        size: nextSize,
        transferred: nextTransferred,
        bytesPerSecond: nextSpeed,
        sourceDeviceName: local.sourceDeviceName || remote.source_device_name || undefined,
      })
    } else {
      merged.push(local)
    }
  }

  for (const remote of remoteByFileId.values()) {
    if (claimedFileIds.has(remote.file_id)) continue
    merged.push(remoteViewToTransferTask(remote))
  }

  const active = merged
    .filter((item) => isActiveTransferStatus(item.status))
    .sort((a, b) => b.createdAt - a.createdAt)
  const finished = merged
    .filter((item) => !isActiveTransferStatus(item.status))
    .sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt))

  return [...active, ...finished]
}

export interface EnqueueDeviceFileInput {
  device: TunnelDevice
  deviceName?: string
  path: string
  name?: string
  size?: number | null
  folder?: string
}

export interface DriveTransfersContextValue {
  tasks: readonly DriveTransferTask[]
  activeCount: number
  pendingBytes: number
  completedRevision: number
  driveEnabled: boolean
  quota: DriveQuotaView | null
  remoteLoading: boolean
  remoteError: string | null
  refreshTransfers: () => void
  enqueueBrowserFiles: (
    files: readonly File[],
    folder: string,
    opts?: { quotaOverride?: DriveQuotaView | null; notify?: boolean }
  ) => DriveTransferTask[]
  enqueueDeviceFile: (input: EnqueueDeviceFileInput) => DriveTransferTask | null
  cancel: (id: string) => void
  retry: (id: string) => void
  dismiss: (id: string) => void
  dismissFinished: () => void
}

const DriveTransfersContext = createContext<DriveTransfersContextValue | null>(null)

let nextTransferId = 0

function createLocalSpeedTracker() {
  let lastAt = Date.now()
  let lastBytes = 0
  let lastSpeed: number | undefined
  return (sent: number): number | undefined => {
    const now = Date.now()
    const dt = now - lastAt
    if (dt >= 500 && sent > lastBytes) {
      lastSpeed = Math.round(((sent - lastBytes) * 1000) / dt)
      lastAt = now
      lastBytes = sent
    }
    return lastSpeed
  }
}

export function DriveTransfersProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const hostHttp = useHostHttp()
  const hostUi = useHostUi()
  const tunnelManager = useHostTunnelManager()
  const hostBound = useHostBound()
  const supportsSse = useHostCapability("http.sse")
  const accountId = useHostMirror((s) => s.accountId)
  const devices = useHostMirror((s) => s.devices)
  const quota = useDriveQuota()
  const driveEnabled = Boolean(accountId && quota?.enabled)
  const transfersClient = useMemo(() => createHostDriveTransfersClient(hostHttp), [hostHttp])

  const [localTasks, setLocalTasks] = useState<DriveTransferTask[]>([])
  const [remoteByFileId, setRemoteByFileId] = useState<Map<string, DriveTransferTaskView>>(() => new Map())
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [remoteError, setRemoteError] = useState<string | null>(null)
  const [sseConnected, setSseConnected] = useState(false)
  const [completedRevision, setCompletedRevision] = useState(0)

  const queueRef = useRef<TransferJob[]>([])
  const jobsByIdRef = useRef(new Map<string, TransferJob>())
  const controllersRef = useRef(new Map<string, AbortController>())
  const runningRef = useRef(false)
  const localCompletedFileIdsRef = useRef(new Set<string>())
  const remoteDoneFileIdsRef = useRef(new Set<string>())
  const remoteUnsupportedRef = useRef(false)
  const latestRef = useRef({
    accountId,
    hostBound,
    hostHttp,
    hostUi,
    transfersClient,
    tunnelManager,
    t,
    quota,
  })
  useEffect(() => {
    latestRef.current = {
      accountId,
      hostBound,
      hostHttp,
      hostUi,
      transfersClient,
      tunnelManager,
      t,
      quota,
    }
  })

  // Cancel & clear queued + remote tasks if the signed-in account switches or signs out.
  const prevAccountRef = useRef<string | null>(accountId)
  useEffect(() => {
    if (prevAccountRef.current === accountId) return
    prevAccountRef.current = accountId
    for (const ctrl of controllersRef.current.values()) ctrl.abort()
    controllersRef.current.clear()
    queueRef.current = []
    jobsByIdRef.current.clear()
    localCompletedFileIdsRef.current.clear()
    remoteDoneFileIdsRef.current.clear()
    remoteUnsupportedRef.current = false
    queueMicrotask(() => {
      setLocalTasks([])
      setRemoteByFileId(new Map())
      setRemoteError(null)
      setRemoteLoading(false)
      setSseConnected(false)
    })
  }, [accountId])

  // Abort in-flight transfers and drop retained `File` references on unmount.
  useEffect(() => {
    const controllers = controllersRef.current
    const jobsById = jobsByIdRef.current
    return () => {
      for (const ctrl of controllers.values()) ctrl.abort()
      controllers.clear()
      queueRef.current = []
      jobsById.clear()
    }
  }, [])

  const applyRemoteSnapshot = useCallback((items: DriveTransferTaskView[], announceNewDone: boolean) => {
    let newlyDone = false
    const next = new Map<string, DriveTransferTaskView>()
    for (const item of items) {
      next.set(item.file_id, item)
      if (item.status === "done") {
        if (
          announceNewDone &&
          !remoteDoneFileIdsRef.current.has(item.file_id) &&
          !localCompletedFileIdsRef.current.has(item.file_id)
        ) {
          newlyDone = true
        }
        remoteDoneFileIdsRef.current.add(item.file_id)
      }
    }
    setRemoteByFileId(next)
    if (newlyDone) {
      invalidateDriveQuota()
      setCompletedRevision((n) => n + 1)
    }
  }, [])

  const applyRemoteUpsert = useCallback((view: DriveTransferTaskView) => {
    setRemoteByFileId((prev) => {
      const next = new Map(prev)
      next.set(view.file_id, view)
      return next
    })
    if (
      view.status === "done" &&
      !remoteDoneFileIdsRef.current.has(view.file_id) &&
      !localCompletedFileIdsRef.current.has(view.file_id)
    ) {
      remoteDoneFileIdsRef.current.add(view.file_id)
      invalidateDriveQuota()
      setCompletedRevision((n) => n + 1)
    }
  }, [])

  const fetchRemoteTransfers = useCallback(
    async (opts?: { initial?: boolean; announceNewDone?: boolean }) => {
      const { accountId: activeAccountId, hostBound: bound, transfersClient: client } = latestRef.current
      if (!activeAccountId || !bound || remoteUnsupportedRef.current) return
      if (opts?.initial) {
        setRemoteLoading(true)
        setRemoteError(null)
      }
      try {
        const res = await client.listDriveTransfers()
        setRemoteError(null)
        applyRemoteSnapshot(res.transfers, Boolean(opts?.announceNewDone))
      } catch (err) {
        if (err instanceof ControlApiError && (err.status === 404 || err.status === 405)) {
          remoteUnsupportedRef.current = true
          setRemoteError(null)
        } else if (opts?.initial) {
          setRemoteError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (opts?.initial) setRemoteLoading(false)
      }
    },
    [applyRemoteSnapshot]
  )

  const refreshTransfers = useCallback(() => {
    remoteUnsupportedRef.current = false
    void fetchRemoteTransfers({ initial: true, announceNewDone: true })
  }, [fetchRemoteTransfers])

  // Initial hydration + live SSE subscription for cross-tab / cross-device / Orches / attachment transfers.
  useEffect(() => {
    if (!accountId || !hostBound) return
    let disposed = false
    const abort = new AbortController()

    void fetchRemoteTransfers({ initial: true, announceNewDone: false })

    // Hosts without `"http.sse"` (e.g. short-lived Mobile WebViews) rely on active polling instead of background SSE.
    if (!supportsSse) {
      return () => {
        disposed = true
        abort.abort()
      }
    }

    const runSse = async () => {
      let retryMs = SSE_INITIAL_RETRY_MS
      let hasConnectedOnce = false
      while (!disposed && !abort.signal.aborted && !remoteUnsupportedRef.current) {
        try {
          if (hasConnectedOnce) {
            // Re-sync after a reconnect gap so no completions or removals were missed.
            await fetchRemoteTransfers({ initial: false, announceNewDone: true })
          }
          if (disposed || abort.signal.aborted) break
          setSseConnected(true)
          hasConnectedOnce = true
          retryMs = SSE_INITIAL_RETRY_MS
          await latestRef.current.transfersClient.streamDriveTransferEvents(
            (ev) => {
              if (disposed) return
              if (ev.event === "upsert") {
                applyRemoteUpsert(ev.data)
              } else if (ev.event === "remove") {
                setRemoteByFileId((prev) => {
                  if (!prev.has(ev.data.file_id)) return prev
                  const next = new Map(prev)
                  next.delete(ev.data.file_id)
                  return next
                })
              } else if (ev.event === "cleared") {
                const removedSet = new Set(ev.data.removed_ids)
                setRemoteByFileId((prev) => {
                  let changed = false
                  const next = new Map(prev)
                  for (const fid of removedSet) {
                    if (next.delete(fid)) changed = true
                  }
                  return changed ? next : prev
                })
              }
            },
            abort.signal
          )
        } catch (err) {
          if (disposed || abort.signal.aborted) break
          if (err instanceof ControlApiError && err.code === "sse_unsupported") {
            break
          }
          if (err instanceof ControlApiError && (err.status === 404 || err.status === 405)) {
            remoteUnsupportedRef.current = true
            break
          }
        } finally {
          if (!disposed) setSseConnected(false)
        }
        if (disposed || abort.signal.aborted || remoteUnsupportedRef.current) break
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, retryMs)
          abort.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true }
          )
        })
        retryMs = Math.min(SSE_MAX_RETRY_MS, Math.round(retryMs * 1.6))
      }
    }

    void runSse()

    const onVisibility = () => {
      if (document.visibilityState === "visible" && !disposed) {
        void fetchRemoteTransfers({ initial: false, announceNewDone: true })
      }
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }

    return () => {
      disposed = true
      abort.abort()
      setSseConnected(false)
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
    }
  }, [accountId, applyRemoteUpsert, fetchRemoteTransfers, hostBound, supportsSse])

  const tasks = useMemo(
    () => mergeDriveTransferTasks(localTasks, remoteByFileId),
    [localTasks, remoteByFileId]
  )

  const pendingBytes = useMemo(
    () =>
      tasks
        .filter((item) => isActiveTransferStatus(item.status))
        .reduce((sum, item) => sum + item.size, 0),
    [tasks]
  )

  const activeCount = useMemo(
    () => tasks.filter((item) => isActiveTransferStatus(item.status)).length,
    [tasks]
  )

  // 1-second polling fallback whenever SSE is disconnected (or unsupported) while transfers are active.
  useEffect(() => {
    if (!accountId || !hostBound || remoteUnsupportedRef.current) return
    if (sseConnected && supportsSse) return
    if (activeCount <= 0) return
    const timer = setInterval(() => {
      void fetchRemoteTransfers({ initial: false, announceNewDone: true })
    }, FALLBACK_POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [accountId, activeCount, fetchRemoteTransfers, hostBound, sseConnected, supportsSse])

  const updateTask = useCallback((id: string, patch: Partial<DriveTransferTask>) => {
    setLocalTasks((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }, [])

  const pump = useCallback(async () => {
    if (runningRef.current) return
    runningRef.current = true
    try {
      for (let job = queueRef.current.shift(); job; job = queueRef.current.shift()) {
        const {
          accountId: activeAccountId,
          hostBound: bound,
          hostHttp: http,
          transfersClient: client,
          tunnelManager: tm,
          t: translate,
          quota: latestQuota,
        } = latestRef.current

        if (!activeAccountId || !bound) {
          updateTask(job.id, {
            status: "failed",
            error: driveErrorMessage(new Error("not signed in"), translate),
            completedAt: Date.now(),
          })
          continue
        }

        const controller = new AbortController()
        controllersRef.current.set(job.id, controller)
        const id = job.id

        try {
          let done: DriveFileView

          if (job.kind === "browser") {
            const speedOf = createLocalSpeedTracker()
            updateTask(id, { status: "uploading", transferred: 0, bytesPerSecond: undefined, error: undefined })
            done = await uploadToDrive(job.file, {
              hostHttp: http,
              folder: job.folder,
              sourceKind: "browser",
              signal: controller.signal,
              onFileCreated: (file) => updateTask(id, { fileId: file.id }),
              onProgress: (sent) => updateTask(id, { transferred: sent, bytesPerSecond: speedOf(sent) }),
            })
          } else {
            if (!tm) {
              throw new TransferError("device_error", translate("panel.offline"))
            }
            const checkAbort = () => {
              if (controller.signal.aborted) {
                throw new TransferError("aborted", "Upload cancelled")
              }
            }

            const runLegacyTunnelUpload = async (): Promise<DriveFileView> => {
              updateTask(id, {
                status: "reading",
                transferred: 0,
                bytesPerSecond: undefined,
                directStream: false,
                error: undefined,
              })
              const parts: Uint8Array[] = []
              let totalRead = 0
              let expectedSize = job.size
              let offset = 0
              let doneReading = false

              while (!doneReading) {
                checkAbort()
                const chunk = await tm.readFile(job.device, job.path, {
                  offsetBytes: offset,
                  maxBytes: LEGACY_DEVICE_SLICE_BYTES,
                })
                checkAbort()
                if (offset === 0) {
                  expectedSize = chunk.size
                  updateTask(id, { size: expectedSize })
                  if (expectedSize <= 0) {
                    throw new Error(translate("drive.uploadEmpty", { name: job.name }))
                  }
                  if (expectedSize > LEGACY_DEVICE_DRIVE_UPLOAD_MAX) {
                    throw new Error(
                      translate("drive.uploadTooLarge", {
                        name: job.name,
                        limit: formatSize(LEGACY_DEVICE_DRIVE_UPLOAD_MAX),
                      })
                    )
                  }
                  const livePlan = planDriveUpload(expectedSize, latestQuota, 0)
                  if (!livePlan.ok) {
                    throw new Error(driveUploadRejection(livePlan, job.name, translate))
                  }
                }
                const bytes = resultBytes(chunk)
                parts.push(bytes)
                totalRead += bytes.byteLength
                offset += chunk.bytes_read
                updateTask(id, {
                  size: Math.max(expectedSize, totalRead),
                  transferred: Math.min(Math.max(expectedSize, totalRead), totalRead),
                })
                if (chunk.eof || chunk.bytes_read === 0 || offset >= chunk.size) {
                  doneReading = true
                }
              }

              checkAbort()
              const payload = concatBytes(parts, totalRead)
              const speedOf = createLocalSpeedTracker()
              updateTask(id, {
                status: "uploading",
                size: payload.byteLength,
                transferred: 0,
                bytesPerSecond: undefined,
                directStream: false,
              })
              return await uploadBytesToDrive(payload, {
                hostHttp: http,
                folder: job.folder,
                filename: job.name,
                mimeType: guessMime(job.name),
                sourceKind: "device",
                sourceDeviceId: job.device.id,
                sourceDeviceName: job.deviceName,
                sourcePath: job.path,
                signal: controller.signal,
                onFileCreated: (file) => updateTask(id, { fileId: file.id }),
                onProgress: (sent) => updateTask(id, { transferred: sent, bytesPerSecond: speedOf(sent) }),
              })
            }

            // Primary path: Connector hashes & streams straight to presigned Cloud Drive S3 (`Device/push_drive_file`)
            // and reports 1-second progress to `/drive/uploads/:fileId/progress` (streamed back via SSE).
            updateTask(id, {
              status: "reading",
              transferred: 0,
              bytesPerSecond: undefined,
              directStream: true,
              error: undefined,
            })
            let useLegacyFallback = false
            let directDone: DriveFileView | null = null
            try {
              checkAbort()
              const stat = await tm.statFile(job.device, job.path, true, {
                timeoutMs: DEVICE_STAT_TIMEOUT_MS,
                signal: controller.signal,
              })
              checkAbort()
              if (!stat.is_file) {
                throw new Error(translate("drive.errorInvalid"))
              }
              updateTask(id, { size: stat.size })
              if (stat.size <= 0) {
                throw new Error(translate("drive.uploadEmpty", { name: job.name }))
              }
              const livePlan = planDriveUpload(stat.size, latestQuota, 0)
              if (!livePlan.ok) {
                throw new Error(driveUploadRejection(livePlan, job.name, translate))
              }
              const sha256 = (stat.sha256 ?? "").trim().toLowerCase()
              if (sha256.length !== 64) {
                useLegacyFallback = true
              } else {
                checkAbort()
                const created = await client.createDriveUpload(
                  {
                    purpose: "transfer",
                    size_bytes: stat.size,
                    sha256,
                    filename: job.name,
                    mime_type: guessMime(job.name),
                    folder: job.folder,
                    on_conflict: "rename",
                    source_kind: "device",
                    source_device_id: job.device.id,
                    source_device_name: job.deviceName,
                    source_path: stat.path,
                  },
                  controller.signal,
                )
                try {
                  updateTask(id, {
                    status: "uploading",
                    size: stat.size,
                    transferred: 0,
                    bytesPerSecond: undefined,
                    directStream: true,
                    fileId: created.file.id,
                  })
                  checkAbort()
                  const pushed = await tm.pushDriveFile(
                    job.device,
                    {
                      filePath: stat.path,
                      uploadUrl: created.upload.url,
                      headers: created.upload.headers,
                      fileId: created.file.id,
                      expectedSha256: sha256,
                    },
                    {
                      timeoutMs: computeDevicePushTimeoutMs(stat.size),
                      signal: controller.signal,
                    }
                  )
                  checkAbort()
                  directDone = await client.completeDriveUpload(
                    created.file.id,
                    pushed.etag,
                    undefined,
                    controller.signal,
                  )
                } catch (pushErr) {
                  const aborted =
                    controller.signal.aborted ||
                    (pushErr instanceof TransferError && pushErr.code === "aborted")
                  const fallbackLegacy = isMethodNotFound(pushErr)
                  void client
                    .cancelDriveTransfer(created.file.id, {
                      reason: aborted || fallbackLegacy ? "cancelled" : "failed",
                      ...(!aborted && !fallbackLegacy
                        ? { error: pushErr instanceof Error ? pushErr.message : String(pushErr) }
                        : {}),
                    })
                    .catch(() => undefined)
                  if (fallbackLegacy) {
                    updateTask(id, { fileId: undefined })
                    useLegacyFallback = true
                  } else {
                    throw pushErr
                  }
                }
              }
            } catch (statErr) {
              if (isMethodNotFound(statErr)) {
                useLegacyFallback = true
              } else {
                throw statErr
              }
            }

            done =
              directDone ??
              (useLegacyFallback
                ? await runLegacyTunnelUpload()
                : (() => {
                    throw new Error(translate("drive.errorUpload"))
                  })())
          }

          localCompletedFileIdsRef.current.add(done.id)
          updateTask(id, {
            status: "done",
            size: done.size_bytes,
            transferred: done.size_bytes,
            bytesPerSecond: undefined,
            name: done.name,
            fileId: done.id,
            drivePath: done.path,
            completedAt: Date.now(),
          })
          // Release completed `File` handles promptly (finished tasks cannot be retried).
          jobsByIdRef.current.delete(id)
          invalidateDriveQuota()
          setCompletedRevision((n) => n + 1)
          if (job.kind === "device") {
            const targetFolder = job.folder
            const targetFileId = done.id
            latestRef.current.hostUi.toast(
              translate("drive.savedToDriveDone", { name: done.name }),
              "success",
              {
                action: {
                  label: translate("drive.openInDrive"),
                  onClick: () =>
                    latestRef.current.hostUi.navigate({
                      kind: "drive",
                      path: targetFolder,
                      fileId: targetFileId,
                    }),
                },
              },
            )
          }
        } catch (err) {
          const aborted =
            controller.signal.aborted || (err instanceof TransferError && err.code === "aborted")
          updateTask(
            id,
            aborted
              ? { status: "cancelled", bytesPerSecond: undefined, completedAt: Date.now() }
              : {
                  status: "failed",
                  bytesPerSecond: undefined,
                  error: driveErrorMessage(
                    err,
                    latestRef.current.t,
                    job.kind === "browser" ? job.file.name : job.name
                  ),
                  completedAt: Date.now(),
                }
          )
        } finally {
          controllersRef.current.delete(id)
        }
      }
    } finally {
      runningRef.current = false
    }
  }, [updateTask])

  const enqueueBrowserFiles = useCallback(
    (
      files: readonly File[],
      folder: string,
      opts?: { quotaOverride?: DriveQuotaView | null; notify?: boolean }
    ): DriveTransferTask[] => {
      if (!files.length) return []
      const effectiveQuota = opts?.quotaOverride ?? latestRef.current.quota
      let reserved = pendingBytes
      const accepted: File[] = []
      for (const file of files) {
        const plan = planDriveUpload(file.size, effectiveQuota, reserved)
        if (!plan.ok) {
          hostUi.toast(driveUploadRejection(plan, file.name, t), "danger")
          continue
        }
        reserved += file.size
        accepted.push(file)
      }
      if (!accepted.length) return []

      const now = Date.now()
      const createdTasks: DriveTransferTask[] = []
      const jobs: TransferJob[] = []
      for (const file of accepted) {
        const id = `drv_tx_${++nextTransferId}`
        const job: TransferJob = { id, kind: "browser", file, folder }
        jobs.push(job)
        jobsByIdRef.current.set(id, job)
        createdTasks.push({
          id,
          name: file.name,
          folder,
          size: file.size,
          transferred: 0,
          status: "queued",
          sourceKind: "browser",
          canCancel: true,
          canRetry: true,
          createdAt: now,
        })
      }

      queueRef.current.push(...jobs)
      setLocalTasks((prev) => [...createdTasks.slice().reverse(), ...prev])
      void pump()

      if (opts?.notify) {
        const label =
          createdTasks.length === 1
            ? t("drive.uploadStartedOne", { name: createdTasks[0]!.name })
            : t("drive.uploadStartedMany", { count: createdTasks.length })
        hostUi.toast(label, "success", {
          action: {
            label: t("drive.viewTransfers"),
            onClick: () => hostUi.navigate({ kind: "drive", path: folder, tab: "transfers" }),
          },
        })
      }

      return createdTasks
    },
    [hostUi, pendingBytes, pump, t]
  )

  const enqueueDeviceFile = useCallback(
    (input: EnqueueDeviceFileInput): DriveTransferTask | null => {
      const name = input.name || input.path.split(/[\\/]/).pop() || "file"
      const folder = input.folder || DRIVE_ROOT
      if (!accountId || !quota?.enabled) {
        hostUi.toast(t("drive.disabledTitle"), "danger")
        return null
      }
      if (input.device.presence !== "online") {
        hostUi.toast(t("panel.offline"), "danger")
        return null
      }
      const knownSize = typeof input.size === "number" && Number.isFinite(input.size) ? input.size : null
      if (knownSize !== null) {
        const plan = planDriveUpload(knownSize, quota, pendingBytes)
        if (!plan.ok) {
          hostUi.toast(driveUploadRejection(plan, name, t), "danger")
          return null
        }
      }

      const deviceName =
        input.deviceName || devices.find((d) => d.id === input.device.id)?.name || input.device.id
      const id = `drv_tx_${++nextTransferId}`
      const job: TransferJob = {
        id,
        kind: "device",
        device: {
          id: input.device.id,
          mode_hint: input.device.mode_hint,
          presence: input.device.presence,
        },
        deviceName,
        path: input.path,
        name,
        size: knownSize ?? 0,
        folder,
      }
      const task: DriveTransferTask = {
        id,
        name,
        folder,
        size: knownSize ?? 0,
        transferred: 0,
        status: "queued",
        sourceKind: "device",
        sourceDeviceId: input.device.id,
        sourceDeviceName: deviceName,
        sourcePath: input.path,
        canCancel: true,
        canRetry: true,
        createdAt: Date.now(),
      }

      jobsByIdRef.current.set(id, job)
      queueRef.current.push(job)
      setLocalTasks((prev) => [task, ...prev])
      void pump()

      hostUi.toast(t("drive.uploadStartedOne", { name }), "success", {
        action: {
          label: t("drive.viewTransfers"),
          onClick: () => hostUi.navigate({ kind: "drive", tab: "transfers" }),
        },
      })

      return task
    },
    [accountId, devices, hostUi, pendingBytes, pump, quota, t]
  )

  const cancel = useCallback(
    (id: string) => {
      const controller = controllersRef.current.get(id)
      if (controller) {
        controller.abort()
        return
      }
      queueRef.current = queueRef.current.filter((job) => job.id !== id)
      updateTask(id, { status: "cancelled", bytesPerSecond: undefined, completedAt: Date.now() })
    },
    [updateTask]
  )

  const retry = useCallback(
    (id: string) => {
      const existing = jobsByIdRef.current.get(id)
      if (!existing) return
      if (controllersRef.current.has(id) || queueRef.current.some((job) => job.id === id)) return
      updateTask(id, {
        status: "queued",
        transferred: 0,
        bytesPerSecond: undefined,
        fileId: undefined,
        error: undefined,
        completedAt: undefined,
      })
      queueRef.current.push(existing)
      void pump()
    },
    [pump, updateTask]
  )

  const dismiss = useCallback(
    (id: string) => {
      const target = tasks.find((item) => item.id === id)
      if (target && isActiveTransferStatus(target.status)) return
      const fileId = target?.fileId ?? (id.startsWith("remote:") ? id.slice("remote:".length) : undefined)

      setLocalTasks((prev) => prev.filter((item) => item.id !== id || isActiveTransferStatus(item.status)))
      if (fileId) {
        setRemoteByFileId((prev) => {
          if (!prev.has(fileId)) return prev
          const next = new Map(prev)
          next.delete(fileId)
          return next
        })
        const { accountId: activeAccountId, hostBound: bound, transfersClient: client } = latestRef.current
        if (activeAccountId && bound && !remoteUnsupportedRef.current) {
          void client.deleteDriveTransfer(fileId).catch(() => undefined)
        }
      }
      if (!controllersRef.current.has(id) && !queueRef.current.some((job) => job.id === id)) {
        jobsByIdRef.current.delete(id)
      }
    },
    [tasks]
  )

  const dismissFinished = useCallback(() => {
    setLocalTasks((prev) => {
      const next = prev.filter((item) => isActiveTransferStatus(item.status))
      const keepIds = new Set(next.map((item) => item.id))
      for (const key of [...jobsByIdRef.current.keys()]) {
        if (!keepIds.has(key)) jobsByIdRef.current.delete(key)
      }
      return next
    })
    setRemoteByFileId((prev) => {
      const next = new Map<string, DriveTransferTaskView>()
      for (const [fid, item] of prev) {
        if (isActiveTransferStatus(mapRemoteTransferStatus(item.status))) {
          next.set(fid, item)
        }
      }
      return next
    })
    const { accountId: activeAccountId, hostBound: bound, transfersClient: client } = latestRef.current
    if (activeAccountId && bound && !remoteUnsupportedRef.current) {
      void client.clearDriveTransfers().catch(() => undefined)
    }
  }, [])

  const value = useMemo<DriveTransfersContextValue>(
    () => ({
      tasks,
      activeCount,
      pendingBytes,
      completedRevision,
      driveEnabled,
      quota,
      remoteLoading,
      remoteError,
      refreshTransfers,
      enqueueBrowserFiles,
      enqueueDeviceFile,
      cancel,
      retry,
      dismiss,
      dismissFinished,
    }),
    [
      activeCount,
      cancel,
      completedRevision,
      dismiss,
      dismissFinished,
      driveEnabled,
      enqueueBrowserFiles,
      enqueueDeviceFile,
      pendingBytes,
      quota,
      refreshTransfers,
      remoteError,
      remoteLoading,
      retry,
      tasks,
    ]
  )

  return <DriveTransfersContext.Provider value={value}>{children}</DriveTransfersContext.Provider>
}

export function useDriveTransfers(): DriveTransfersContextValue {
  const ctx = useContext(DriveTransfersContext)
  if (!ctx) {
    throw new Error("useDriveTransfers must be used within DriveTransfersProvider")
  }
  return ctx
}

/** Optional hook for components rendered outside Providers (e.g. isolated unit tests). */
export function useOptionalDriveTransfers(): DriveTransfersContextValue | null {
  return useContext(DriveTransfersContext)
}
