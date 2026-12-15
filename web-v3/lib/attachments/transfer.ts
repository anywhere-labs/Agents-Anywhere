// Sending files to a work device (docs/v3/client-experience-proposal.md §3.2), framework-free:
//
//   ≤ the device's RPC cap (settings.max_rpc_file_bytes, 10 MiB by default) → aa.v3.Device/save_attachment, bytes in
//                                                                              the RPC (base64), with session_id so the
//                                                                              device files it under the conversation.
//   > the cap                                                               → Cloud Drive: POST /drive/uploads
//                                                                              (presigned PUT straight to storage,
//                                                                              streamed directly from File with 4 MiB
//                                                                              incremental SHA-256), /complete, then
//                                                                              aa.v3.Device/fetch_drive_file and the
//                                                                              device downloads it itself.
//   encrypted device, > the cap                                             → same, but the bytes are AES-256-GCM
//                                                                              encrypted with a one-time key that only
//                                                                              travels inside the E2EE tunnel.
//
// Limits are checked when the file is picked (planTransfer), not after a failed upload.

import { sha256HexOfBlob, sha256HexOfBytes } from "@/lib/crypto/sha256"
import { requireSubtleCrypto } from "@/lib/crypto/webcrypto"
import { createThrottledDriveProgressReporter } from "@/lib/drive/progress-reporter"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import type {
  DriveFileView,
  DriveQuotaView,
  DriveTransferProgressPhase,
  DriveTransferSourceKind,
  PresignedHttpTarget,
} from "@/lib/types/v3"

export const DEFAULT_RPC_MAX_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENTS = 10
export const AES_GCM_TAG_BYTES = 16

/** Bounded RPC deadline for device-side Cloud Drive fetch/push (2 min min, +2s/MiB, 30 min max). */
export function computeDeviceDriveTimeoutMs(sizeBytes: number): number {
  const mib = Math.max(0, Math.ceil(sizeBytes / (1024 * 1024)))
  return Math.max(120_000, Math.min(1_800_000, 120_000 + mib * 2_000))
}

export interface AttachmentRef {
  path: string
  name: string
  mime: string
  size: number
  /** True when referring directly to an existing file or folder on the device (`file_ref`), not an uploaded copy. */
  isFileRef?: boolean
  /** True when this `file_ref` points to a local directory rather than a regular file. */
  isDirectory?: boolean
}

export type TransferRoute =
  | { kind: "rpc" }
  | { kind: "drive" }
  | { kind: "reject"; reason: "drive_disabled" | "too_large" | "quota" | "empty"; limit?: number }

export interface TransferLimits {
  /** The device's per-RPC cap (Device/get_info.max_rpc_file_bytes). */
  rpcMaxBytes?: number | null
  /** The account's drive quota (GET /drive/quota); null when unknown or unreachable. */
  quota?: DriveQuotaView | null
  /** True when targeting an E2EE device (adds 16-byte AES-GCM authentication tag overhead on Drive uploads). */
  encrypted?: boolean
}

/** The RPC cap that applies: the device's own setting, else the control plane's hint, else 10 MiB. */
export function rpcCap(limits: TransferLimits): number {
  return limits.rpcMaxBytes ?? limits.quota?.rpc_direct_max_bytes ?? DEFAULT_RPC_MAX_BYTES
}

/** Which way a file of `size` bytes goes, or why it cannot (decided when the file is picked). */
export function planTransfer(size: number, limits: TransferLimits): TransferRoute {
  if (size <= 0) return { kind: "reject", reason: "empty" }
  const cap = rpcCap(limits)
  if (size <= cap) return { kind: "rpc" }
  const q = limits.quota
  if (!q || !q.enabled) return { kind: "reject", reason: "drive_disabled", limit: cap }
  const driveSize = limits.encrypted ? size + AES_GCM_TAG_BYTES : size
  if (q.max_file_bytes != null && driveSize > q.max_file_bytes) {
    return { kind: "reject", reason: "too_large", limit: q.max_file_bytes }
  }
  if (q.remaining_bytes != null && driveSize > q.remaining_bytes) {
    return { kind: "reject", reason: "quota", limit: q.remaining_bytes }
  }
  return { kind: "drive" }
}

export interface TransferRpcOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

/** What the transfer needs from the device tunnel and the control plane. */
export interface TransferPorts {
  saveAttachment: (
    payload: {
      session_id: string
      name: string
      base64: string
      mime?: string
      cwd?: string
    },
    options?: TransferRpcOptions
  ) => Promise<{ path: string; name: string; mime: string; size: number }>
  fetchDriveFile: (
    payload: {
      session_id: string
      file_id: string
      name: string
      mime?: string
      sha256?: string
      file_key?: string
      download_url?: string
      iv_base64url?: string
    },
    options?: TransferRpcOptions
  ) => Promise<{ path: string; name: string; mime: string; size: number }>
  createUpload?: (payload: {
    purpose: "transfer"
    size_bytes: number
    sha256: string
    /** Left out for sealed (ephemeral_key) uploads: the control plane sees no plaintext metadata. */
    filename?: string | null
    mime_type?: string | null
    encryption_mode: "none" | "ephemeral_key"
    encryption_nonce?: string | null
    source_kind?: DriveTransferSourceKind | null
    source_device_id?: string | null
    source_device_name?: string | null
  }) => Promise<{ file: DriveFileView; upload: PresignedHttpTarget }>
  reportProgress?: (
    fileId: string,
    payload: {
      phase?: DriveTransferProgressPhase
      transferred_bytes: number
      total_bytes?: number
      bytes_per_second?: number | null
    }
  ) => Promise<unknown>
  completeUpload?: (fileId: string, etag: string | null) => Promise<DriveFileView>
  createDownload?: (fileId: string) => Promise<{ file: DriveFileView; download: PresignedHttpTarget }>
  /** Removes a drive object the device never took (best effort; otherwise it waits for its TTL). */
  deleteUpload?: (fileId: string, opts?: { reason?: "cancelled" | "failed"; error?: string }) => Promise<unknown>
}

export type TransferPhase = "reading" | "uploading" | "saving"

export interface TransferProgress {
  phase: TransferPhase
  /** Bytes of the file handled so far in this phase. */
  sent: number
  total: number
}

export class TransferError extends Error {
  constructor(
    readonly code: "unimplemented" | "upload_failed" | "aborted" | "device_error",
    message: string
  ) {
    super(message)
    this.name = "TransferError"
  }
}

/** A device that does not know the method yet (older Connector): MeshCall `method_not_found` / `unimplemented`. */
export function isUnimplemented(err: unknown): boolean {
  return isMethodNotFound(err)
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ""
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(out)
}

export async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  return sha256HexOfBytes(bytes)
}

/** A PUT to a presigned target with upload progress (fetch has none for request bodies). Accepts Blob/File directly for zero-copy streaming. */
export function putWithProgress(
  target: PresignedHttpTarget,
  body: Uint8Array | Blob,
  onProgress: (sent: number) => void,
  signal?: AbortSignal
): Promise<{ etag: string | null }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(target.method, target.url)
    for (const [k, v] of Object.entries(target.headers ?? {})) {
      // The browser sets these itself and refuses them.
      if (/^(host|content-length)$/i.test(k)) continue
      xhr.setRequestHeader(k, v)
    }
    xhr.upload.onprogress = (e) => onProgress(e.loaded)
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        // Storage only shows ETag when its CORS rule exposes it; asking for a hidden header logs an error.
        const exposed = /^etag:/im.test(xhr.getAllResponseHeaders())
        resolve({ etag: exposed ? xhr.getResponseHeader("etag") : null })
      } else reject(new TransferError("upload_failed", `Cloud drive upload failed (HTTP ${xhr.status})`))
    }
    xhr.onerror = () => reject(new TransferError("upload_failed", "Cloud drive upload failed (network)"))
    xhr.onabort = () => reject(new TransferError("aborted", "Upload cancelled"))
    signal?.addEventListener("abort", () => xhr.abort(), { once: true })
    xhr.send(body as unknown as XMLHttpRequestBodyInit)
  })
}

/** base64url without padding (RFC 4648 §5): how the one-time key and nonce travel. */
export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/**
 * One-time AES-256-GCM encryption for encrypted devices (§3.2, Connector `fetch_drive_file`): random 32-byte key and
 * 12-byte nonce, no AAD; the upload is ciphertext‖16-byte tag (what WebCrypto returns). The nonce goes to the drive as
 * `encryption_nonce`, the key only to the device through the E2EE tunnel; both base64url without padding.
 */
async function encryptForDevice(plain: Uint8Array): Promise<{ data: Uint8Array; key: string; nonce: string }> {
  const subtle = requireSubtleCrypto("Encrypted device file transfer")
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const key = await subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"])
  const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plain as BufferSource))
  return { data: sealed, key: bytesToBase64Url(raw), nonce: bytesToBase64Url(nonce) }
}

/**
 * Send one file to the device and return how the message refers to it. `route` comes from planTransfer (a rejected
 * route never gets here). Throws TransferError("unimplemented") when the device cannot fetch from the drive yet.
 */
export async function transferAttachment(
  file: File,
  opts: {
    route: Exclude<TransferRoute, { kind: "reject" }>
    sessionId: string
    cwd?: string
    encrypted: boolean
    ports: TransferPorts
    onProgress?: (p: TransferProgress) => void
    signal?: AbortSignal
  }
): Promise<AttachmentRef> {
  const { route, sessionId, cwd, ports, onProgress, signal } = opts
  const mime = file.type || "application/octet-stream"
  const total = file.size
  const check = () => {
    if (signal?.aborted) throw new TransferError("aborted", "Upload cancelled")
  }

  onProgress?.({ phase: "reading", sent: 0, total })

  if (route.kind === "rpc") {
    const bytes = new Uint8Array(await file.arrayBuffer())
    check()
    onProgress?.({ phase: "saving", sent: 0, total })
    try {
      const saved = await ports.saveAttachment(
        {
          session_id: sessionId,
          name: file.name,
          base64: bytesToBase64(bytes),
          mime,
          ...(cwd ? { cwd } : {}),
        },
        { timeoutMs: 60_000, signal }
      )
      onProgress?.({ phase: "saving", sent: total, total })
      return { path: saved.path, name: saved.name, mime: saved.mime || mime, size: saved.size }
    } catch (err) {
      if (signal?.aborted) throw new TransferError("aborted", "Upload cancelled")
      throw new TransferError("device_error", err instanceof Error ? err.message : String(err))
    }
  }

  if (!ports.createUpload || !ports.completeUpload) {
    throw new TransferError("upload_failed", "Cloud Drive is unavailable while offline.")
  }

  let sealed: { data: Uint8Array; key: string; nonce: string } | null = null
  let uploadBody: Uint8Array | Blob
  let uploadSize: number
  let sha256: string

  if (opts.encrypted) {
    requireSubtleCrypto("Encrypted device file transfer")
    const bytes = new Uint8Array(await file.arrayBuffer())
    check()
    sealed = await encryptForDevice(bytes)
    uploadBody = sealed.data
    uploadSize = sealed.data.byteLength
    sha256 = await sha256HexOf(sealed.data)
    onProgress?.({ phase: "reading", sent: total, total })
  } else {
    // Stream SHA-256 in 4 MiB slices and pass the native File straight to XHR so 1–2 GiB uploads never buffer in JS RAM.
    sha256 = await sha256HexOfBlob(file, {
      signal,
      onProgress: (hashed) => onProgress?.({ phase: "reading", sent: Math.min(total, hashed), total }),
      onAbort: () => new TransferError("aborted", "Upload cancelled"),
    })
    uploadBody = file
    uploadSize = total
  }
  check()

  const created = await ports.createUpload({
    purpose: "transfer",
    size_bytes: uploadSize,
    sha256,
    ...(sealed ? {} : { filename: file.name, mime_type: mime }),
    encryption_mode: sealed ? "ephemeral_key" : "none",
    encryption_nonce: sealed?.nonce ?? null,
    source_kind: "attachment",
  })
  // Whatever fails from here on leaves an object the device never took: remove it rather than let it hold quota.
  const discard = (err?: unknown) => {
    const aborted =
      Boolean(signal?.aborted) || (err instanceof TransferError && err.code === "aborted")
    const reason: "cancelled" | "failed" = aborted ? "cancelled" : "failed"
    const message = !aborted && err instanceof Error ? err.message : undefined
    void ports.deleteUpload?.(created.file.id, { reason, ...(message ? { error: message } : {}) })?.catch(() => undefined)
  }
  const progressReporter = ports.reportProgress
    ? createThrottledDriveProgressReporter({
        totalBytes: uploadSize,
        signal,
        send: (payload) => ports.reportProgress!(created.file.id, payload),
      })
    : null
  onProgress?.({ phase: "uploading", sent: 0, total })
  let downloadUrl: string | undefined
  try {
    const put = await putWithProgress(
      created.upload,
      uploadBody,
      (sent) => {
        onProgress?.({ phase: "uploading", sent: Math.min(total, sent), total })
        progressReporter?.report(sent, "uploading")
      },
      signal
    )
    progressReporter?.stop()
    check()
    await ports.completeUpload(created.file.id, put.etag)
    if (ports.createDownload) {
      const dl = await ports.createDownload(created.file.id)
      downloadUrl = dl.download.url
    }
  } catch (err) {
    progressReporter?.stop()
    discard(err)
    throw err
  }
  onProgress?.({ phase: "saving", sent: 0, total })
  try {
    const saved = await ports.fetchDriveFile(
      {
        session_id: sessionId,
        file_id: created.file.id,
        name: file.name,
        mime,
        sha256,
        ...(downloadUrl ? { download_url: downloadUrl } : {}),
        ...(sealed ? { file_key: sealed.key, iv_base64url: sealed.nonce } : {}),
      },
      {
        timeoutMs: computeDeviceDriveTimeoutMs(uploadSize),
        signal,
      }
    )
    return { path: saved.path, name: saved.name, mime: saved.mime || mime, size: saved.size }
  } catch (err) {
    discard()
    if (signal?.aborted) throw new TransferError("aborted", "Upload cancelled")
    if (isUnimplemented(err)) {
      throw new TransferError("unimplemented", "This device's Connector cannot receive large files yet")
    }
    throw new TransferError("device_error", err instanceof Error ? err.message : String(err))
  }
}
