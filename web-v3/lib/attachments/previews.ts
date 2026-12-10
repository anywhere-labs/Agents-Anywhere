"use client"

// Image previews for attachments (client-experience-proposal §3.3): an image sent from this browser shows its local
// thumbnail at once (by device path); otherwise the bytes are read from the device (`read_file`, ≤ the RPC cap) once
// and kept as an object URL, keyed by device + path (+ mtime once known).

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord } from "@/lib/types/v3"
import {
  bytesOfReadResult,
  concatBytes,
  DOWNLOAD_MAX_BYTES,
  RPC_READ_CHUNK_BYTES,
} from "@/lib/workbench/file-preview-utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const MAX_SENT_PREVIEWS = 100
const MAX_DEVICE_IMAGES = 100

const sentPreviews = new Map<string, string>()

/** Keep a sent image's local object URL for its device path (LRU-bounded so memory stays capped). */
export function rememberPreview(path: string, url: string) {
  const prev = sentPreviews.get(path)
  if (prev && prev !== url) {
    URL.revokeObjectURL(prev)
  }
  if (sentPreviews.has(path)) sentPreviews.delete(path)
  sentPreviews.set(path, url)
  while (sentPreviews.size > MAX_SENT_PREVIEWS) {
    const oldestKey = sentPreviews.keys().next().value
    if (oldestKey === undefined) break
    const oldestUrl = sentPreviews.get(oldestKey)
    sentPreviews.delete(oldestKey)
    if (oldestUrl) URL.revokeObjectURL(oldestUrl)
  }
}

export function sentPreview(path: string): string | undefined {
  return sentPreviews.get(path)
}

const IMAGE_READ_MAX = DOWNLOAD_MAX_BYTES
const deviceImages = new Map<string, Promise<string | null>>()

function evictDeviceImageEntry(key: string) {
  const pending = deviceImages.get(key)
  deviceImages.delete(key)
  if (pending) {
    void pending.then((url) => {
      if (url) URL.revokeObjectURL(url)
    })
  }
}

/** Revoke and drop all cached attachment object URLs (e.g. on account switch or sign-out). */
export function clearAttachmentPreviews(): void {
  for (const url of sentPreviews.values()) {
    URL.revokeObjectURL(url)
  }
  sentPreviews.clear()
  for (const pending of deviceImages.values()) {
    void pending.then((url) => {
      if (url) URL.revokeObjectURL(url)
    })
  }
  deviceImages.clear()
}

/** An image on the device as an object URL (null when it cannot be read: too large, gone, offline). */
export function loadDeviceImage(
  manager: DeviceTunnelManager,
  device: TunnelDevice,
  path: string,
  mime: string
): Promise<string | null> {
  const local = sentPreviews.get(path)
  if (local) return Promise.resolve(local)
  const key = `${device.id}:${path}`
  const hit = deviceImages.get(key)
  if (hit) {
    // Refresh LRU order.
    deviceImages.delete(key)
    deviceImages.set(key, hit)
    return hit
  }
  const task: Promise<string | null> = (async () => {
    try {
      const first = await manager.readFile(device, path, { maxBytes: RPC_READ_CHUNK_BYTES })
      if (first.size > IMAGE_READ_MAX) return null
      const chunks: Uint8Array[] = [bytesOfReadResult(first)]
      let offset = first.offset + first.bytes_read
      let lastEof = first.eof
      while (!lastEof && offset < first.size && offset < IMAGE_READ_MAX) {
        const next = await manager.readFile(device, path, {
          offsetBytes: offset,
          maxBytes: RPC_READ_CHUNK_BYTES,
        })
        if (next.bytes_read === 0) break
        chunks.push(bytesOfReadResult(next))
        offset += next.bytes_read
        lastEof = next.eof
      }
      if (!lastEof) return null
      const bytes = concatBytes(chunks)
      return URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime || "application/octet-stream" }))
    } catch {
      return null
    }
  })()
  deviceImages.set(key, task)
  void task.then((url) => {
    if (!url && deviceImages.get(key) === task) deviceImages.delete(key)
  })
  while (deviceImages.size > MAX_DEVICE_IMAGES) {
    const oldestKey = deviceImages.keys().next().value
    if (oldestKey === undefined || oldestKey === key) break
    evictDeviceImageEntry(oldestKey)
  }
  return task
}
