"use client"

// Account-wide Cloud Drive transfer queue (persists across workbench routes):
//   - Browser file uploads (from `/drive` Upload button or drag-and-drop)
//   - Remote/local device file uploads (from `FileBrowser` / `FilePreview` → Cloud Drive)
//
// Device uploads prefer direct streaming from Connector to Cloud Drive (`Device/fs_stat` + `Device/push_drive_file`)
// so files up to the account's full Cloud Drive limit (default 2 GiB) bypass browser memory and MeshCall bandwidth.
// Older Connectors without `push_drive_file` fall back to chunked tunnel reads (4 MiB slices, up to 256 MiB).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"

import { driveErrorMessage, driveUploadRejection } from "@/components/drive/drive-labels"
import { useI18n } from "@/components/i18n-provider"
import { completeDriveUpload, createDriveUpload, deleteDriveFile } from "@/lib/api/control-http"
import { TransferError } from "@/lib/attachments/transfer"
import { planDriveUpload } from "@/lib/drive/entries"
import { DRIVE_ROOT, driveFileHref, driveTransfersHref } from "@/lib/drive/paths"
import { uploadBytesToDrive, uploadToDrive } from "@/lib/drive/upload"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord, DriveFileView, DriveQuotaView, ReadFileResult } from "@/lib/types/v3"
import { invalidateDriveQuota, useDriveQuota } from "@/lib/workbench/device-info"
import { formatSize } from "@/lib/workbench/time"

export type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export type DriveTransferStatus = "queued" | "reading" | "uploading" | "done" | "failed" | "cancelled"

export interface DriveTransferTask {
  id: string
  name: string
  folder: string
  size: number
  transferred: number
  status: DriveTransferStatus
  sourceKind: "browser" | "device"
  sourceDeviceId?: string
  sourceDeviceName?: string
  sourcePath?: string
  /** True when the device streams straight to Cloud Drive S3 (`Device/push_drive_file`) without per-byte browser progress. */
  directStream?: boolean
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

/** Bounded RPC deadline for `Device/push_drive_file` (2 min min, +2s/MiB, 30 min max). */
export function computeDevicePushTimeoutMs(sizeBytes: number): number {
  const mib = Math.max(0, Math.ceil(sizeBytes / (1024 * 1024)))
  return Math.max(120_000, Math.min(1_800_000, 120_000 + mib * 2_000))
}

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

export function DriveTransfersProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const router = useRouter()
  const { activeAccount, devices, getFreshAccessToken, tunnelManager } = useWorkbench()
  const quota = useDriveQuota()
  const serverUrl = activeAccount?.serverUrl ?? null
  const accountId = activeAccount?.accountId ?? null
  const driveEnabled = Boolean(activeAccount && quota?.enabled)

  const [tasks, setTasks] = useState<DriveTransferTask[]>([])
  const [completedRevision, setCompletedRevision] = useState(0)

  const queueRef = useRef<TransferJob[]>([])
  const jobsByIdRef = useRef(new Map<string, TransferJob>())
  const controllersRef = useRef(new Map<string, AbortController>())
  const runningRef = useRef(false)
  const latestRef = useRef({
    serverUrl,
    getFreshAccessToken,
    tunnelManager,
    t,
    quota,
    router,
  })
  useEffect(() => {
    latestRef.current = { serverUrl, getFreshAccessToken, tunnelManager, t, quota, router }
  })

  // Cancel & clear queued tasks if the signed-in account switches or signs out.
  const prevAccountRef = useRef<string | null>(accountId)
  useEffect(() => {
    if (prevAccountRef.current === accountId) return
    prevAccountRef.current = accountId
    for (const ctrl of controllersRef.current.values()) ctrl.abort()
    controllersRef.current.clear()
    queueRef.current = []
    jobsByIdRef.current.clear()
    queueMicrotask(() => setTasks([]))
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

  const updateTask = useCallback((id: string, patch: Partial<DriveTransferTask>) => {
    setTasks((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }, [])

  const pump = useCallback(async () => {
    if (runningRef.current) return
    runningRef.current = true
    try {
      for (let job = queueRef.current.shift(); job; job = queueRef.current.shift()) {
        const {
          serverUrl: url,
          getFreshAccessToken: getToken,
          tunnelManager: tm,
          t: translate,
          quota: latestQuota,
        } = latestRef.current

        if (!url) {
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
            updateTask(id, { status: "uploading", transferred: 0, error: undefined })
            done = await uploadToDrive(job.file, {
              serverUrl: url,
              getToken,
              folder: job.folder,
              signal: controller.signal,
              onProgress: (sent) => updateTask(id, { transferred: sent }),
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
              updateTask(id, { status: "reading", transferred: 0, directStream: false, error: undefined })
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
              updateTask(id, { status: "uploading", size: payload.byteLength, transferred: 0, directStream: false })
              return await uploadBytesToDrive(payload, {
                serverUrl: url,
                getToken,
                folder: job.folder,
                filename: job.name,
                mimeType: guessMime(job.name),
                signal: controller.signal,
                onProgress: (sent) => updateTask(id, { transferred: sent }),
              })
            }

            // Primary path: Connector hashes & streams straight to presigned Cloud Drive S3 (`Device/push_drive_file`).
            updateTask(id, { status: "reading", transferred: 0, directStream: true, error: undefined })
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
                const token = await getToken()
                checkAbort()
                const created = await createDriveUpload(url, token, {
                  purpose: "transfer",
                  size_bytes: stat.size,
                  sha256,
                  filename: job.name,
                  mime_type: guessMime(job.name),
                  folder: job.folder,
                  on_conflict: "rename",
                })
                try {
                  updateTask(id, { status: "uploading", size: stat.size, transferred: 0, directStream: true })
                  checkAbort()
                  const pushed = await tm.pushDriveFile(
                    job.device,
                    {
                      filePath: stat.path,
                      uploadUrl: created.upload.url,
                      headers: created.upload.headers,
                    },
                    {
                      timeoutMs: computeDevicePushTimeoutMs(stat.size),
                      signal: controller.signal,
                    }
                  )
                  checkAbort()
                  directDone = await completeDriveUpload(url, await getToken(), created.file.id, pushed.etag)
                } catch (pushErr) {
                  void getToken()
                    .then((tok) => deleteDriveFile(url, tok, created.file.id))
                    .catch(() => undefined)
                  if (isMethodNotFound(pushErr)) {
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

            done = directDone ?? (useLegacyFallback ? await runLegacyTunnelUpload() : (() => {
              throw new Error(translate("drive.errorUpload"))
            })())
          }

          updateTask(id, {
            status: "done",
            size: done.size_bytes,
            transferred: done.size_bytes,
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
            toast.success(translate("drive.savedToDriveDone", { name: done.name }), {
              action: {
                label: translate("drive.openInDrive"),
                onClick: () => latestRef.current.router.push(driveFileHref(targetFolder, targetFileId)),
              },
            })
          }
        } catch (err) {
          const aborted =
            controller.signal.aborted || (err instanceof TransferError && err.code === "aborted")
          updateTask(
            id,
            aborted
              ? { status: "cancelled", completedAt: Date.now() }
              : {
                  status: "failed",
                  error: driveErrorMessage(err, latestRef.current.t, job.kind === "browser" ? job.file.name : job.name),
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
          toast.error(driveUploadRejection(plan, file.name, t))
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
          createdAt: now,
        })
      }

      queueRef.current.push(...jobs)
      setTasks((prev) => [...createdTasks.slice().reverse(), ...prev])
      void pump()

      if (opts?.notify) {
        const label =
          createdTasks.length === 1
            ? t("drive.uploadStartedOne", { name: createdTasks[0]!.name })
            : t("drive.uploadStartedMany", { count: createdTasks.length })
        toast.success(label, {
          action: {
            label: t("drive.viewTransfers"),
            onClick: () => router.push(driveTransfersHref(folder)),
          },
        })
      }

      return createdTasks
    },
    [pendingBytes, pump, router, t]
  )

  const enqueueDeviceFile = useCallback(
    (input: EnqueueDeviceFileInput): DriveTransferTask | null => {
      const name = input.name || input.path.split(/[\\/]/).pop() || "file"
      const folder = input.folder || DRIVE_ROOT
      if (!activeAccount || !quota?.enabled) {
        toast.error(t("drive.disabledTitle"))
        return null
      }
      if (input.device.presence !== "online") {
        toast.error(t("panel.offline"))
        return null
      }
      const knownSize = typeof input.size === "number" && Number.isFinite(input.size) ? input.size : null
      if (knownSize !== null) {
        const plan = planDriveUpload(knownSize, quota, pendingBytes)
        if (!plan.ok) {
          toast.error(driveUploadRejection(plan, name, t))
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
        createdAt: Date.now(),
      }

      jobsByIdRef.current.set(id, job)
      queueRef.current.push(job)
      setTasks((prev) => [task, ...prev])
      void pump()

      toast.success(t("drive.uploadStartedOne", { name }), {
        action: {
          label: t("drive.viewTransfers"),
          onClick: () => router.push(driveTransfersHref()),
        },
      })

      return task
    },
    [activeAccount, devices, pendingBytes, pump, quota, router, t]
  )

  const cancel = useCallback(
    (id: string) => {
      const controller = controllersRef.current.get(id)
      if (controller) {
        controller.abort()
        return
      }
      queueRef.current = queueRef.current.filter((job) => job.id !== id)
      updateTask(id, { status: "cancelled", completedAt: Date.now() })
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
        error: undefined,
        completedAt: undefined,
      })
      queueRef.current.push(existing)
      void pump()
    },
    [pump, updateTask]
  )

  const dismiss = useCallback((id: string) => {
    setTasks((prev) => prev.filter((item) => item.id !== id || isActiveTransferStatus(item.status)))
    if (!controllersRef.current.has(id) && !queueRef.current.some((job) => job.id === id)) {
      jobsByIdRef.current.delete(id)
    }
  }, [])

  const dismissFinished = useCallback(() => {
    setTasks((prev) => {
      const next = prev.filter((item) => isActiveTransferStatus(item.status))
      const keepIds = new Set(next.map((item) => item.id))
      for (const key of [...jobsByIdRef.current.keys()]) {
        if (!keepIds.has(key)) jobsByIdRef.current.delete(key)
      }
      return next
    })
  }, [])

  const value = useMemo<DriveTransfersContextValue>(
    () => ({
      tasks,
      activeCount,
      pendingBytes,
      completedRevision,
      driveEnabled,
      quota,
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
