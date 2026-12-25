// Uploading a file into a drive folder from the drive page: the same presigned flow as large attachments
// (lib/attachments/transfer.ts): POST /drive/uploads → PUT straight to storage with progress → /complete.
// The file keeps its own name in the folder; a taken name gets a " (1)" suffix from the server.

import { completeDriveUpload, createDriveUpload, deleteDriveFile } from "@/lib/api/control-http"
import { createHostDriveTransfersClient } from "@/lib/api/host-http-client"
import { putWithProgress, sha256HexOf, TransferError } from "@/lib/attachments/transfer"
import { sha256HexOfBlob } from "@/lib/crypto/sha256"
import { createServerDriveProgressReporter } from "@/lib/drive/progress-reporter"
import type { HostHttpService } from "@/lib/kernel"
import type { DriveFileView, DriveTransferSourceKind } from "@/lib/types/v3"

export type DriveUploadTransportOptions =
  | {
      hostHttp: HostHttpService
      serverUrl?: string
      getToken?: () => Promise<string>
    }
  | {
      hostHttp?: undefined
      serverUrl: string
      getToken: () => Promise<string>
    }

export type DriveUploadOptions = DriveUploadTransportOptions & {
  /** Folder the file goes into, e.g. "/报告/2026". */
  folder: string
  sourceKind?: DriveTransferSourceKind
  sourceDeviceId?: string
  sourceDeviceName?: string
  sourcePath?: string
  onFileCreated?: (file: DriveFileView) => void
  onProgress?: (sent: number, total: number) => void
  signal?: AbortSignal
}

export type DriveBytesUploadOptions = DriveUploadOptions & {
  filename: string
  mimeType?: string | null
}

async function uploadPreparedToDrive(
  body: Uint8Array | Blob,
  sizeBytes: number,
  sha256: string,
  opts: DriveBytesUploadOptions
): Promise<DriveFileView> {
  const {
    hostHttp,
    serverUrl,
    getToken,
    folder,
    filename,
    mimeType,
    sourceKind,
    sourceDeviceId,
    sourceDeviceName,
    sourcePath,
    onFileCreated,
    onProgress,
    signal,
  } = opts
  const check = () => {
    if (signal?.aborted) throw new TransferError("aborted", "Upload cancelled")
  }
  check()
  const hostTransfers = hostHttp ? createHostDriveTransfersClient(hostHttp) : null
  const createPayload = {
    purpose: "transfer" as const,
    size_bytes: sizeBytes,
    sha256,
    filename,
    mime_type: mimeType || "application/octet-stream",
    folder,
    on_conflict: "rename" as const,
    ...(sourceKind ? { source_kind: sourceKind } : {}),
    ...(sourceDeviceId ? { source_device_id: sourceDeviceId } : {}),
    ...(sourceDeviceName ? { source_device_name: sourceDeviceName } : {}),
    ...(sourcePath ? { source_path: sourcePath } : {}),
  }
  const created = hostTransfers
    ? await hostTransfers.createDriveUpload(createPayload, signal)
    : await createDriveUpload(serverUrl!, await getToken!(), createPayload)
  onFileCreated?.(created.file)
  const reporter = hostHttp
    ? createServerDriveProgressReporter({
        hostHttp,
        fileId: created.file.id,
        totalBytes: sizeBytes,
        signal,
      })
    : createServerDriveProgressReporter({
        serverUrl: serverUrl!,
        getToken: getToken!,
        fileId: created.file.id,
        totalBytes: sizeBytes,
        signal,
      })
  try {
    onProgress?.(0, sizeBytes)
    const put = await putWithProgress(
      created.upload,
      body,
      (sent) => {
        onProgress?.(sent, sizeBytes)
        reporter.report(sent, "uploading")
      },
      signal
    )
    reporter.stop()
    check()
    if (hostTransfers) {
      return await hostTransfers.completeDriveUpload(created.file.id, put.etag, undefined, signal)
    }
    return await completeDriveUpload(serverUrl!, await getToken!(), created.file.id, put.etag)
  } catch (err) {
    reporter.stop()
    const aborted =
      Boolean(signal?.aborted) || (err instanceof TransferError && err.code === "aborted")
    const cleanupOpts = {
      reason: (aborted ? "cancelled" : "failed") as "cancelled" | "failed",
      ...(aborted ? {} : { error: err instanceof Error ? err.message : String(err) }),
    }
    // The reservation would otherwise hold quota until it expires; record failure/cancellation in transfer ledger.
    if (hostTransfers) {
      void hostTransfers.cancelDriveTransfer(created.file.id, cleanupOpts).catch(() => undefined)
    } else if (serverUrl && getToken) {
      void getToken()
        .then((tok) => deleteDriveFile(serverUrl, tok, created.file.id, cleanupOpts))
        .catch(() => undefined)
    }
    throw err
  }
}

/** Upload an in-memory byte buffer (from legacy device tunnel read) to Cloud Drive. */
export async function uploadBytesToDrive(
  bytes: Uint8Array,
  opts: DriveBytesUploadOptions
): Promise<DriveFileView> {
  if (opts.signal?.aborted) throw new TransferError("aborted", "Upload cancelled")
  const sha256 = await sha256HexOf(bytes)
  return uploadPreparedToDrive(bytes, bytes.byteLength, sha256, opts)
}

/** Stream-hash and upload a browser File to Cloud Drive without buffering the full file in JS RAM. */
export async function uploadToDrive(file: File, opts: DriveUploadOptions): Promise<DriveFileView> {
  if (opts.signal?.aborted) throw new TransferError("aborted", "Upload cancelled")
  const sha256 = await sha256HexOfBlob(file, {
    signal: opts.signal,
    onAbort: () => new TransferError("aborted", "Upload cancelled"),
  })
  return uploadPreparedToDrive(file, file.size, sha256, {
    ...opts,
    filename: file.name,
    mimeType: file.type || "application/octet-stream",
  })
}
