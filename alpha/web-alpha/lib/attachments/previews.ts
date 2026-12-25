"use client"

// Image previews for attachments (client-experience-proposal §3.3): an image sent from this browser shows its local
// thumbnail at once (by device path); otherwise the bytes are read from the device (`read_file`, ≤ the RPC cap) once
// and kept as an object URL, keyed by device + path, with explicit manual invalidation & force-reload hooks.

import { useSyncExternalStore } from "react"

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
const MAX_INVALIDATION_PATHS = 500
const MAX_PREFIX_INVALIDATIONS = 64

const sentPreviews = new Map<string, string>()

let invalidationSeq = 0
let globalInvalidationRev = 0
const pathInvalidationRevs = new Map<string, number>()
const prefixInvalidations: Array<{ prefix: string; rev: number }> = []
const invalidationListeners = new Set<() => void>()

function notifyInvalidation(): void {
  for (const listener of invalidationListeners) {
    listener()
  }
}

function isPathMatchingPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}\\`)
}

/** Subscribe to manual image/attachment invalidation events (for reactive re-fetch in mounted image views). */
export function subscribeDeviceImageInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener)
  return () => {
    invalidationListeners.delete(listener)
  }
}

/** Current monotonic invalidation revision for a given device file path (0 before any manual invalidation). */
export function getDeviceImageRevision(path: string | null | undefined): number {
  let rev = globalInvalidationRev
  if (!path) return rev
  const exact = pathInvalidationRevs.get(path)
  if (exact !== undefined && exact > rev) rev = exact
  for (let i = prefixInvalidations.length - 1; i >= 0; i--) {
    const entry = prefixInvalidations[i]!
    if (entry.rev <= rev) break
    if (isPathMatchingPrefix(path, entry.prefix)) {
      rev = entry.rev
      break
    }
  }
  return rev
}

/** React hook returning the latest manual-invalidation revision for `path` so mounted previews reload fresh bytes. */
export function useDeviceImageRevision(path: string | null | undefined): number {
  return useSyncExternalStore(
    subscribeDeviceImageInvalidation,
    () => getDeviceImageRevision(path),
    () => 0
  )
}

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

function evictSentPreview(path: string) {
  const prev = sentPreviews.get(path)
  if (!prev) return
  sentPreviews.delete(path)
  URL.revokeObjectURL(prev)
}

/**
 * Invalidate one cached device image/attachment preview (both local sent thumbnail and tunnel-fetched object URL)
 * and notify mounted image components rendering `path` so they re-fetch fresh bytes immediately.
 */
export function invalidateDeviceImage(deviceId: string, path: string): void {
  if (!path) return
  evictSentPreview(path)
  if (deviceId) {
    evictDeviceImageEntry(`${deviceId}:${path}`)
  } else {
    const suffix = `:${path}`
    for (const key of [...deviceImages.keys()]) {
      if (key.endsWith(suffix)) evictDeviceImageEntry(key)
    }
  }
  const rev = ++invalidationSeq
  if (pathInvalidationRevs.has(path)) pathInvalidationRevs.delete(path)
  pathInvalidationRevs.set(path, rev)
  while (pathInvalidationRevs.size > MAX_INVALIDATION_PATHS) {
    const oldest = pathInvalidationRevs.keys().next().value
    if (oldest === undefined) break
    pathInvalidationRevs.delete(oldest)
  }
  notifyInvalidation()
}

/**
 * Invalidate cached device images for a whole device or a directory subtree (e.g. on manual FileBrowser refresh,
 * SubagentPanelView refresh, or session reload) and notify affected mounted image components.
 */
export function invalidateDeviceImages(deviceId?: string, dirPrefix?: string): void {
  const trimmedPrefix = dirPrefix?.replace(/[\\/]+$/, "") || ""
  if (!deviceId) {
    for (const url of sentPreviews.values()) {
      URL.revokeObjectURL(url)
    }
    sentPreviews.clear()
    for (const key of [...deviceImages.keys()]) {
      evictDeviceImageEntry(key)
    }
    globalInvalidationRev = ++invalidationSeq
    pathInvalidationRevs.clear()
    prefixInvalidations.length = 0
    notifyInvalidation()
    return
  }

  const devicePrefix = `${deviceId}:`
  if (trimmedPrefix) {
    for (const path of [...sentPreviews.keys()]) {
      if (isPathMatchingPrefix(path, trimmedPrefix)) evictSentPreview(path)
    }
    for (const key of [...deviceImages.keys()]) {
      if (!key.startsWith(devicePrefix)) continue
      const entryPath = key.slice(devicePrefix.length)
      if (isPathMatchingPrefix(entryPath, trimmedPrefix)) evictDeviceImageEntry(key)
    }
    const rev = ++invalidationSeq
    const existingIdx = prefixInvalidations.findIndex((item) => item.prefix === trimmedPrefix)
    if (existingIdx >= 0) prefixInvalidations.splice(existingIdx, 1)
    prefixInvalidations.push({ prefix: trimmedPrefix, rev })
    while (prefixInvalidations.length > MAX_PREFIX_INVALIDATIONS) {
      prefixInvalidations.shift()
    }
    notifyInvalidation()
    return
  }

  for (const url of sentPreviews.values()) {
    URL.revokeObjectURL(url)
  }
  sentPreviews.clear()
  for (const key of [...deviceImages.keys()]) {
    if (key.startsWith(devicePrefix)) evictDeviceImageEntry(key)
  }
  globalInvalidationRev = ++invalidationSeq
  pathInvalidationRevs.clear()
  prefixInvalidations.length = 0
  notifyInvalidation()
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
  pathInvalidationRevs.clear()
  prefixInvalidations.length = 0
}

/** An image on the device as an object URL (null when it cannot be read: too large, gone, offline). */
export function loadDeviceImage(
  manager: DeviceTunnelManager,
  device: TunnelDevice,
  path: string,
  mime: string,
  options?: { force?: boolean }
): Promise<string | null> {
  const force = Boolean(options?.force)
  const key = `${device.id}:${path}`
  if (force) {
    evictSentPreview(path)
    evictDeviceImageEntry(key)
  } else {
    const local = sentPreviews.get(path)
    if (local) return Promise.resolve(local)
    const hit = deviceImages.get(key)
    if (hit) {
      // Refresh LRU order.
      deviceImages.delete(key)
      deviceImages.set(key, hit)
      return hit
    }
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
