"use client"

import { useEffect, useState } from "react"
import { AlertCircle, ImageIcon } from "lucide-react"

import { ImageLightbox } from "@/components/session/message-attachments"
import { useSessionFilePreviewOpener } from "@/components/session/session-file-preview-context"
import { dashboardApi } from "@/features/dashboard/api"
import type { SessionView } from "@/features/dashboard/types"
import { openNativeFilePreviewWindow } from "@/lib/file-preview-window"
import { cn } from "@/lib/utils"

type CachedDeviceImage = {
  objectUrl: string
  name: string
  mediaType: string
}

const MAX_CACHED_IMAGES = 50
const imageCache = new Map<string, CachedDeviceImage>()
const inFlightReads = new Map<string, Promise<CachedDeviceImage>>()

function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "")
  return normalized.split("/").pop() || path
}

function inferImageMediaType(name: string, fallback?: string): string {
  if (fallback && !fallback.endsWith("/*") && fallback !== "application/octet-stream") {
    return fallback
  }
  const lower = name.toLowerCase()
  if (/\.(png|apng)$/.test(lower)) return "image/png"
  if (/\.jpe?g$/.test(lower)) return "image/jpeg"
  if (/\.gif$/.test(lower)) return "image/gif"
  if (/\.webp$/.test(lower)) return "image/webp"
  if (/\.avif$/.test(lower)) return "image/avif"
  if (/\.svg$/.test(lower)) return "image/svg+xml"
  if (/\.bmp$/.test(lower)) return "image/bmp"
  return fallback || "application/octet-stream"
}

function cacheKeyFor(connectorId: string, root: string, path: string): string {
  const normalizedPath = path.replace(/\\/g, "/")
  return `${connectorId}\0${root}\0${normalizedPath}`
}

function readCachedImage(key: string): CachedDeviceImage | null {
  const existing = imageCache.get(key)
  if (!existing) return null
  imageCache.delete(key)
  imageCache.set(key, existing)
  return existing
}

function storeCachedImage(key: string, entry: CachedDeviceImage): void {
  const previous = imageCache.get(key)
  if (previous) {
    imageCache.delete(key)
    if (previous.objectUrl !== entry.objectUrl) {
      URL.revokeObjectURL(previous.objectUrl)
    }
  }
  imageCache.set(key, entry)
  while (imageCache.size > MAX_CACHED_IMAGES) {
    const oldestKey = imageCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = imageCache.get(oldestKey)
    imageCache.delete(oldestKey)
    if (oldest) URL.revokeObjectURL(oldest.objectUrl)
  }
}

async function fetchDeviceImage(
  token: string,
  connectorId: string,
  root: string,
  path: string,
  fallbackName: string,
  preferredMediaType?: string,
): Promise<CachedDeviceImage> {
  const key = cacheKeyFor(connectorId, root, path)
  const cached = readCachedImage(key)
  if (cached) return cached

  const pending = inFlightReads.get(key)
  if (pending) return pending

  const request = (async () => {
    const response = await dashboardApi.connectorFsRead(token, connectorId, root, path)
    const file = response.result
    const blob = await dashboardApi.downloadBlob(token, file.downloadUrl)
    const name = file.name || fallbackName
    const mediaType = inferImageMediaType(
      name,
      file.mediaType || blob.type || preferredMediaType,
    )
    const objectUrl = URL.createObjectURL(new Blob([blob], { type: mediaType }))
    const entry: CachedDeviceImage = { objectUrl, name, mediaType }
    storeCachedImage(key, entry)
    return entry
  })().finally(() => {
    inFlightReads.delete(key)
  })

  inFlightReads.set(key, request)
  return request
}

export function DeviceInlineImage({
  token,
  session,
  path,
  alt,
  title,
  mediaType,
  maxHeightClass,
}: {
  token: string
  session: SessionView
  path: string
  alt?: string
  title?: string
  mediaType?: string
  maxHeightClass?: string
}) {
  const openFilePreview = useSessionFilePreviewOpener()
  const root = session.cwd || "."
  const fallbackName = fileNameFromPath(path)
  const cacheKey = cacheKeyFor(session.connectorId, root, path)
  const initialCached = readCachedImage(cacheKey)

  const [entry, setEntry] = useState<CachedDeviceImage | null>(initialCached)
  const [error, setError] = useState<string | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  useEffect(() => {
    const cached = readCachedImage(cacheKey)
    if (cached) {
      setEntry(cached)
      setError(null)
      return
    }
    let cancelled = false
    setEntry(null)
    setError(null)

    fetchDeviceImage(token, session.connectorId, root, path, fallbackName, mediaType)
      .then((loaded) => {
        if (!cancelled) {
          setEntry(loaded)
          setError(null)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
        }
      })

    return () => {
      cancelled = true
    }
  }, [cacheKey, fallbackName, mediaType, path, root, session.connectorId, token])

  const openFallbackPreview = () => {
    const file = {
      name: entry?.name || fallbackName,
      path,
      mediaType: entry?.mediaType || mediaType,
    }
    if (openFilePreview) {
      openFilePreview({
        ...file,
        source: "workspace",
        root,
      })
      return
    }
    openNativeFilePreviewWindow({
      token,
      connectorId: session.connectorId,
      root,
      file,
    })
  }

  if (error) {
    return (
      <button
        type="button"
        onClick={openFallbackPreview}
        title={title || error}
        className="my-2 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        <AlertCircle className="size-3.5 shrink-0 text-destructive" />
        <ImageIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{alt || fallbackName}</span>
      </button>
    )
  }

  if (!entry) {
    return (
      <span
        role="status"
        aria-label={`Loading ${alt || fallbackName}`}
        className="aa-attachment-shimmer my-2 inline-block h-40 w-[min(360px,75vw)] rounded-lg bg-muted/40 align-middle"
      />
    )
  }

  const label = alt || entry.name

  return (
    <>
      <button
        type="button"
        aria-label={`Preview ${label}`}
        onClick={() => setLightboxOpen(true)}
        className="my-2 inline-block w-fit max-w-full rounded-lg p-0 text-left align-middle outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={entry.objectUrl}
          alt={label}
          title={title}
          loading="lazy"
          className={cn(
            "block h-auto max-w-full rounded-lg border border-border/60 object-contain",
            maxHeightClass ?? "max-h-[360px]",
          )}
        />
      </button>
      <ImageLightbox
        images={[{ id: cacheKey, name: label, src: entry.objectUrl }]}
        activeId={lightboxOpen ? cacheKey : null}
        onActiveIdChange={(next) => setLightboxOpen(Boolean(next))}
      />
    </>
  )
}
