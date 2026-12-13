// Uploading a file into a drive folder from the drive page: the same presigned flow as large attachments
// (lib/attachments/transfer.ts): POST /drive/uploads → PUT straight to storage with progress → /complete.
// The file keeps its own name in the folder; a taken name gets a " (1)" suffix from the server.

import { completeDriveUpload, createDriveUpload, deleteDriveFile } from "@/lib/api/control-http"
import { putWithProgress, sha256HexOf, TransferError } from "@/lib/attachments/transfer"
import { sha256HexOfBlob } from "@/lib/crypto/sha256"
import { createServerDriveProgressReporter } from "@/lib/drive/progress-reporter"
import type { DriveFileView, DriveTransferSourceKind } from "@/lib/types/v3"

export interface DriveUploadOptions {
  serverUrl: string
  getToken: () => Promise<string>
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

export interface DriveBytesUploadOptions extends DriveUploadOptions {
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
  const token = await getToken()
  const created = await createDriveUpload(serverUrl, token, {
    purpose: "transfer",
    size_bytes: sizeBytes,
    sha256,
    filename,
    mime_type: mimeType || "application/octet-stream",
    folder,
    on_conflict: "rename",
    ...(sourceKind ? { source_kind: sourceKind } : {}),
    ...(sourceDeviceId ? { source_device_id: sourceDeviceId } : {}),
    ...(sourceDeviceName ? { source_device_name: sourceDeviceName } : {}),
    ...(sourcePath ? { source_path: sourcePath } : {}),
  })
  onFileCreated?.(created.file)
  const reporter = createServerDriveProgressReporter({
    serverUrl,
    getToken,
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
    return await completeDriveUpload(serverUrl, await getToken(), created.file.id, put.etag)
  } catch (err) {
    reporter.stop()
    const aborted =
      Boolean(signal?.aborted) || (err instanceof TransferError && err.code === "aborted")
    // The reservation would otherwise hold quota until it expires; record failure/cancellation in transfer ledger.
    void getToken()
      .then((tok) =>
        deleteDriveFile(serverUrl, tok, created.file.id, {
          reason: aborted ? "cancelled" : "failed",
          ...(aborted ? {} : { error: err instanceof Error ? err.message : String(err) }),
        })
      )
      .catch(() => undefined)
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
