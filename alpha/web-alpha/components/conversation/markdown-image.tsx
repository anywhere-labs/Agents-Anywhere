"use client"

import { memo, useEffect, useState } from "react"
import type * as React from "react"
import {
  ExternalLinkIcon,
  FileIcon,
  ImageIcon,
  ImageOffIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"
import type { ExtraProps } from "streamdown"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { LocalFileOpenButton } from "@/components/workbench/local-file-actions"
import { useDeviceImageRevision } from "@/lib/attachments/previews"
import { driveRefOfHref } from "@/lib/drive/refs"
import { fileRefOfHref } from "@/lib/file-refs"
import {
  blobUrlToBase64,
  isNativeMobileBridgeActive,
  nativeImageViewer,
} from "@/lib/mobile-embed/native-ui"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { cn } from "@/lib/utils"
import { mimeOfPath } from "@/lib/workbench/file-lang"
import { appendCacheBustQuery } from "@/lib/workbench/file-preview-utils"
import { resolveDevicePath } from "@/lib/workbench/tree"
import { useThreadEnv } from "./env"
import { threadMemory } from "./virtual"

interface DeviceImageLoadState {
  key: string
  status: "ready" | "error"
  url: string | null
}

function baseNameOf(rawPath: string): string {
  const parts = rawPath.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || rawPath
}

function isNativeDeviceImageUrl(url: string): boolean {
  return (
    url.startsWith("aa-app://") ||
    url.startsWith("https://appassets.androidplatform.net/__aa/")
  )
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/**
 * Compact, bounded cache key for `threadMemory.imageDims` so inline Base64 `data:image/*` payloads
 * or long signed URLs are never retained as full Map keys in memory.
 */
export function stableImageDimsKey(prefix: string, raw: string): string {
  if (!raw.startsWith("data:") && raw.length <= 256) {
    return `${prefix}:${raw}`
  }
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193)
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b)
  }
  return `${prefix}:h:${raw.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
}

function cachedImageBoxStyle(dims: { w: number; h: number } | null, maxHeightRem: number): React.CSSProperties | undefined {
  if (!dims) return undefined
  return {
    aspectRatio: `${dims.w} / ${dims.h}`,
    width: `min(${dims.w}px, calc(${maxHeightRem}rem * ${dims.w} / ${dims.h}))`,
  }
}

function LinkedMarkdownImage({
  src,
  alt,
  className,
}: {
  src: string
  alt: string
  className?: string
}) {
  const env = useThreadEnv()
  const fileRef = fileRefOfHref(src)
  const resolvedPath = fileRef ? resolveDevicePath(fileRef.path, env.sessionMeta?.cwd) : ""
  const invalidatedRev = useDeviceImageRevision(resolvedPath || null)
  const refreshToken = (env.imageRefreshEpoch ?? 0) + invalidatedRev
  const mime = resolvedPath ? mimeOfPath(resolvedPath) || "image/png" : "image/png"
  const immediateSrc = fileRef
    ? (resolvedPath
        ? env.imageSrc(
            resolvedPath,
            mime,
            baseNameOf(fileRef.path),
            refreshToken > 0 ? { cacheBust: refreshToken } : undefined
          )
        : "") || null
    : refreshToken > 0
      ? appendCacheBustQuery(src, refreshToken)
      : src
  const requestKey = `${resolvedPath}::${mime}::${refreshToken}`
  const [loaded, setLoaded] = useState<{ key: string; url: string | null } | null>(null)

  useEffect(() => {
    if (!fileRef || immediateSrc || !resolvedPath || !env.loadImage) return
    let alive = true
    const key = requestKey
    void env
      .loadImage(resolvedPath, mime)
      .then((url) => {
        if (alive) setLoaded({ key, url })
      })
      .catch(() => {
        if (alive) setLoaded({ key, url: null })
      })
    return () => {
      alive = false
    }
  }, [env, fileRef, immediateSrc, mime, requestKey, resolvedPath])

  const effectiveSrc = immediateSrc ?? (loaded?.key === requestKey ? loaded.url : null)
  if (!effectiveSrc) return alt ? <span>{alt}</span> : null

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={effectiveSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      loading="lazy"
      decoding="async"
      className={cn("inline-block max-w-full align-middle", className)}
    />
  )
}

function DeviceMarkdownImage({
  filePath,
  alt,
  title,
  className,
}: {
  filePath: string
  alt: string
  title?: string
  className?: string
}) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const resolvedPath = resolveDevicePath(filePath, env.sessionMeta?.cwd)
  const fileName = baseNameOf(filePath)
  const displayLabel = alt.trim() || fileName
  const mime = mimeOfPath(resolvedPath) || "image/png"
  const isLocalDesktop = isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice })

  const dimsCacheKey = stableImageDimsKey("md-dev", resolvedPath || filePath)
  const invalidatedRev = useDeviceImageRevision(resolvedPath || null)
  const [retryToken, setRetryToken] = useState(0)
  const [fetched, setFetched] = useState<DeviceImageLoadState | null>(null)
  const [brokenKey, setBrokenKey] = useState<string | null>(null)
  const [zoomed, setZoomed] = useState(false)
  const [dims, setDims] = useState<{ w: number; h: number } | null>(
    () => threadMemory.imageDims.get(dimsCacheKey) ?? null
  )

  const refreshToken = retryToken + (env.imageRefreshEpoch ?? 0) + invalidatedRev
  const immediateSrc =
    (resolvedPath
      ? env.imageSrc(resolvedPath, mime, fileName, refreshToken > 0 ? { cacheBust: refreshToken } : undefined)
      : "") || null
  const requestKey = `${resolvedPath}::${mime}::${refreshToken}`

  useEffect(() => {
    if (immediateSrc || !resolvedPath || !env.loadImage) return
    let alive = true
    const key = requestKey
    void env
      .loadImage(resolvedPath, mime, retryToken > 0 ? { force: true } : undefined)
      .then((url) => {
        if (!alive) return
        setFetched({ key, status: url ? "ready" : "error", url })
      })
      .catch(() => {
        if (!alive) return
        setFetched({ key, status: "error", url: null })
      })
    return () => {
      alive = false
    }
  }, [env, immediateSrc, mime, requestKey, resolvedPath, retryToken])

  const effectiveSrc =
    immediateSrc ?? (fetched?.key === requestKey && fetched.status === "ready" ? fetched.url : null)
  const isLoading =
    !immediateSrc && Boolean(resolvedPath && env.loadImage) && (fetched === null || fetched.key !== requestKey)
  const isBroken = brokenKey === requestKey
  const isError =
    isBroken ||
    (!immediateSrc && (!resolvedPath || !env.loadImage || (fetched?.key === requestKey && fetched.status === "error")))

  const openFileInPanel = () => {
    env.haptic?.("light")
    env.open({ kind: "file", path: filePath })
  }

  const openLightbox = () => {
    if (!effectiveSrc) return
    env.haptic?.("light")
    if (isNativeMobileBridgeActive()) {
      if (isNativeDeviceImageUrl(effectiveSrc)) {
        nativeImageViewer({ title: displayLabel, path: resolvedPath || fileName })
      } else {
        void blobUrlToBase64(effectiveSrc).then((dataBase64) => {
          nativeImageViewer({
            title: displayLabel,
            path: resolvedPath || fileName,
            ...(dataBase64 ? { dataBase64 } : {}),
          })
        })
      }
      return
    }
    setZoomed(true)
  }

  const retryLoad = () => {
    setBrokenKey(null)
    threadMemory.imageDims.delete(dimsCacheKey)
    setDims(null)
    setFetched(null)
    setRetryToken((n) => n + 1)
  }

  const handleContextMenu = (e: React.MouseEvent) => {
    if (!resolvedPath) return
    openLocalPathContextMenu(e, {
      path: resolvedPath,
      kind: "file",
      isLocal: isLocalDesktop,
      t,
      desktopOnly: true,
      buildEntries: (localEntries) => [
        {
          id: "open-file",
          label: t("contextMenu.openFile"),
          icon: "file",
          onSelect: openFileInPanel,
        },
        {
          id: "refresh-image",
          label: t("common.refresh"),
          icon: "refresh",
          onSelect: retryLoad,
        },
        ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
        { type: "separator" },
        {
          id: "copy-path",
          label: t("panel.copyPath"),
          icon: "copy",
          onSelect: () => env.copy(filePath),
        },
      ],
    })
  }

  if (isLoading) {
    if (dims) {
      return (
        <span className="my-2 inline-flex max-w-full flex-col items-start gap-1">
          <span
            role="status"
            aria-busy="true"
            data-md-image="device-loading"
            style={cachedImageBoxStyle(dims, 28)}
            className="inline-flex max-h-[28rem] max-w-full items-center justify-center gap-2 rounded-xl border border-border/60 bg-muted/40 px-3 text-xs text-muted-foreground"
          >
            <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
            <span className="truncate">{displayLabel}</span>
          </span>
        </span>
      )
    }
    return (
      <span
        role="status"
        aria-busy="true"
        data-md-image="device-loading"
        className="my-2 inline-flex max-w-full items-center gap-2 rounded-xl border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      >
        <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
        <span className="truncate">{displayLabel}</span>
      </span>
    )
  }

  if (isError || !effectiveSrc) {
    return (
      <span
        data-md-image="device-error"
        className="my-2 inline-flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-dashed border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
      >
        <ImageOffIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate text-foreground/85">{displayLabel}</span>
        {resolvedPath && (env.loadImage || Boolean(immediateSrc)) && (
          <button
            type="button"
            onClick={retryLoad}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
          >
            <RefreshCwIcon aria-hidden="true" className="size-3" />
            <span>{t("wb.retry")}</span>
          </button>
        )}
        <button
          type="button"
          onClick={openFileInPanel}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary underline-offset-2 hover:underline"
        >
          <FileIcon aria-hidden="true" className="size-3" />
          <span>{t("conv.readImageOpenFile")}</span>
        </button>
      </span>
    )
  }

  return (
    <>
      <span className="my-2 inline-flex max-w-full flex-col items-start gap-1">
        <button
          type="button"
          onClick={openLightbox}
          onContextMenu={handleContextMenu}
          title={title || displayLabel}
          aria-label={t("conv.readImageZoom", { name: displayLabel })}
          data-md-image="device"
          className="group/md-img relative inline-flex max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-card/40 transition-colors hover:border-border focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={effectiveSrc}
            alt={alt || fileName}
            width={dims?.w}
            height={dims?.h}
            loading="lazy"
            decoding="async"
            onLoad={(e) => {
              const img = e.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                threadMemory.setImageDims(dimsCacheKey, img.naturalWidth, img.naturalHeight)
                setDims({ w: img.naturalWidth, h: img.naturalHeight })
              }
            }}
            onError={() => setBrokenKey(requestKey)}
            style={cachedImageBoxStyle(dims, 28)}
            className={cn("block h-auto max-h-[28rem] w-auto max-w-full object-contain select-none", className)}
          />
        </button>
      </span>

      <Dialog open={zoomed} onOpenChange={setZoomed}>
        <DialogContent
          showCloseButton={false}
          className="flex max-h-[calc(100dvh-2rem)] w-[min(92vw,64rem)] max-w-[min(92vw,64rem)] flex-col gap-2 overflow-hidden p-2 sm:max-w-[min(92vw,64rem)]"
        >
          <DialogTitle className="sr-only">{displayLabel}</DialogTitle>
          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden overscroll-contain rounded-[calc(var(--radius-card)-0.5rem)] bg-background/40">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={effectiveSrc}
              alt={alt || fileName}
              className="block h-auto max-h-[calc(80dvh-3.5rem)] w-auto max-w-full object-contain select-none"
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
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 pb-1 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {displayLabel}
              {dims ? ` · ${dims.w} × ${dims.h} px` : ""}
            </span>
            <div className="flex max-w-full shrink items-center gap-1">
              {resolvedPath && (env.loadImage || Boolean(immediateSrc)) && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("common.refresh")}
                  title={t("common.refresh")}
                  onClick={retryLoad}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
              )}
              {isLocalDesktop && resolvedPath && <LocalFileOpenButton path={resolvedPath} variant="ghost" />}
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setZoomed(false)
                  openFileInPanel()
                }}
                className="min-w-0 max-w-full shrink sm:max-w-[55%]"
              >
                <FileIcon className="shrink-0" />
                <span className="min-w-0 truncate">{filePath.split(/[\\/]/).slice(-2).join("/")}</span>
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

function RemoteMarkdownImage({
  src,
  alt,
  title,
  className,
}: {
  src: string
  alt: string
  title?: string
  className?: string
}) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const dimsCacheKey = stableImageDimsKey("md-rem", src)
  const [retryToken, setRetryToken] = useState(0)
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const [zoomed, setZoomed] = useState(false)
  const [dims, setDims] = useState<{ w: number; h: number } | null>(
    () => threadMemory.imageDims.get(dimsCacheKey) ?? null
  )

  const refreshToken = retryToken + (env.imageRefreshEpoch ?? 0)
  const renderKey = `${src}::${refreshToken}`
  const effectiveSrc = refreshToken > 0 ? appendCacheBustQuery(src, refreshToken) : src
  const failed = failedKey === renderKey
  const displayLabel = alt.trim() || t("md.imageNotAvailable")
  const canOpenExternal = isHttpUrl(src)

  const openLightbox = () => {
    env.haptic?.("light")
    if (isNativeMobileBridgeActive() && src.startsWith("data:image/")) {
      const comma = src.indexOf(",")
      const dataBase64 = comma >= 0 ? src.slice(comma + 1) : undefined
      if (dataBase64) {
        nativeImageViewer({ title: displayLabel, path: displayLabel, dataBase64 })
        return
      }
    }
    setZoomed(true)
  }

  if (failed) {
    return (
      <span
        data-md-image="remote-error"
        className="my-2 inline-flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-dashed border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
      >
        <ImageOffIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate text-foreground/85">{displayLabel}</span>
        <button
          type="button"
          onClick={() => {
            setFailedKey(null)
            setRetryToken((n) => n + 1)
          }}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          <RefreshCwIcon aria-hidden="true" className="size-3" />
          <span>{t("wb.retry")}</span>
        </button>
        {canOpenExternal && (
          <button
            type="button"
            onClick={() => env.open({ kind: "url", url: src })}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary underline-offset-2 hover:underline"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
            <span>{t("md.openLink")}</span>
          </button>
        )}
      </span>
    )
  }

  return (
    <>
      <span className="my-2 inline-flex max-w-full flex-col items-start gap-1">
        <button
          type="button"
          onClick={openLightbox}
          title={title || displayLabel}
          aria-label={t("conv.readImageZoom", { name: displayLabel })}
          data-md-image="remote"
          className="group/md-img relative inline-flex max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-card/40 transition-colors hover:border-border focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            key={renderKey}
            src={effectiveSrc}
            alt={alt}
            width={dims?.w}
            height={dims?.h}
            referrerPolicy="no-referrer"
            loading="lazy"
            decoding="async"
            onLoad={(e) => {
              const img = e.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                threadMemory.setImageDims(dimsCacheKey, img.naturalWidth, img.naturalHeight)
                setDims({ w: img.naturalWidth, h: img.naturalHeight })
              }
            }}
            onError={() => setFailedKey(renderKey)}
            style={cachedImageBoxStyle(dims, 28)}
            className={cn("block h-auto max-h-[28rem] w-auto max-w-full object-contain select-none", className)}
          />
        </button>
      </span>

      <Dialog open={zoomed} onOpenChange={setZoomed}>
        <DialogContent
          showCloseButton={false}
          className="flex max-h-[calc(100dvh-2rem)] w-[min(92vw,64rem)] max-w-[min(92vw,64rem)] flex-col gap-2 overflow-hidden p-2 sm:max-w-[min(92vw,64rem)]"
        >
          <DialogTitle className="sr-only">{displayLabel}</DialogTitle>
          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden overscroll-contain rounded-[calc(var(--radius-card)-0.5rem)] bg-background/40">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={effectiveSrc}
              alt={alt}
              referrerPolicy="no-referrer"
              className="block h-auto max-h-[calc(80dvh-3.5rem)] w-auto max-w-full object-contain select-none"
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
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 pb-1 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {displayLabel}
              {dims ? ` · ${dims.w} × ${dims.h} px` : ""}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {canOpenExternal && (
                <>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("common.refresh")}
                    title={t("common.refresh")}
                    onClick={() => {
                      setFailedKey(null)
                      threadMemory.imageDims.delete(dimsCacheKey)
                      setDims(null)
                      setRetryToken((n) => n + 1)
                    }}
                  >
                    <RefreshCwIcon className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setZoomed(false)
                      env.open({ kind: "url", url: src })
                    }}
                  >
                    <ExternalLinkIcon className="shrink-0" />
                    <span>{t("md.openExternalLink")}</span>
                  </Button>
                </>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

export const MarkdownImage = memo(function MarkdownImage(
  props: React.ComponentProps<"img"> & ExtraProps & { "data-in-link"?: string }
) {
  const { src, alt = "", title, className, node: _node, "data-in-link": inLink } = props
  void _node
  const env = useThreadEnv()

  if (typeof src !== "string" || !src.trim()) {
    return null
  }
  const cleanSrc = src.trim()

  if (inLink === "true") {
    return <LinkedMarkdownImage src={cleanSrc} alt={alt} className={className} />
  }

  const driveRef = driveRefOfHref(cleanSrc)
  if (driveRef) {
    return (
      <button
        type="button"
        data-md-image="drive"
        onClick={() => env.open({ kind: "drive", ref: driveRef })}
        className="my-1.5 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-xl border border-border/60 bg-muted/40 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/70"
      >
        <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{alt.trim() || driveRef}</span>
      </button>
    )
  }

  const fileRef = fileRefOfHref(cleanSrc)
  if (fileRef) {
    return <DeviceMarkdownImage filePath={fileRef.path} alt={alt} title={title} className={className} />
  }

  return <RemoteMarkdownImage src={cleanSrc} alt={alt} title={title} className={className} />
})
