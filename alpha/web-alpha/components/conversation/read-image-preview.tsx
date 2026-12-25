"use client"

import { memo, useEffect, useState } from "react"
import {
  Code2Icon,
  FileIcon,
  Grid2x2Icon,
  ImageIcon,
  ImageOffIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { LocalFileOpenButton } from "@/components/workbench/local-file-actions"
import { useDeviceImageRevision } from "@/lib/attachments/previews"
import {
  blobUrlToBase64,
  isNativeMobileBridgeActive,
  nativeImageViewer,
} from "@/lib/mobile-embed/native-ui"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { cn } from "@/lib/utils"
import { resolveDevicePath } from "@/lib/workbench/tree"
import { useThreadEnv } from "./env"
import { stableImageDimsKey } from "./markdown-image"
import { hasMeaningfulImageTextOutput, type ReadImageTarget } from "./read-image"
import { threadMemory } from "./virtual"

const TRANSPARENT_IMAGE_EXT = /\.(png|svg|webp|gif|avif|ico)$/i

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, color-mix(in oklab, var(--muted-foreground) 12%, transparent) 25%, transparent 25%), " +
    "linear-gradient(-45deg, color-mix(in oklab, var(--muted-foreground) 12%, transparent) 25%, transparent 25%), " +
    "linear-gradient(45deg, transparent 75%, color-mix(in oklab, var(--muted-foreground) 12%, transparent) 75%), " +
    "linear-gradient(-45deg, transparent 75%, color-mix(in oklab, var(--muted-foreground) 12%, transparent) 75%)",
  backgroundSize: "14px 14px",
  backgroundPosition: "0 0, 0 7px, 7px -7px, -7px 0px",
}

interface LoadState {
  key: string
  status: "loading" | "ready" | "error"
  url: string | null
}

export const ReadImagePreview = memo(function ReadImagePreview({
  target,
  output,
  active,
  renderSource,
}: {
  target: ReadImageTarget
  output: string
  /** True only while the step collapsible is open — prevents eager image fetches on collapsed steps. */
  active: boolean
  /** Optional renderer for viewing raw source text (e.g. SVG markup or non-trivial text output). */
  renderSource?: () => React.ReactNode
}) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const resolvedPath = target.path ? resolveDevicePath(target.path, env.sessionMeta?.cwd) : ""
  const invalidatedRev = useDeviceImageRevision(resolvedPath || null)
  const isLocalDesktop = isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice })
  const hasSourceToggle = Boolean(renderSource && hasMeaningfulImageTextOutput(output))

  const [viewMode, setViewMode] = useState<"preview" | "source">("preview")
  const [checkerboard, setCheckerboard] = useState(
    () => target.isSvg || TRANSPARENT_IMAGE_EXT.test(target.path || target.name)
  )
  const [zoomed, setZoomed] = useState(false)
  const dimsCacheKey = stableImageDimsKey("read-img", resolvedPath || target.path || target.name)
  const [retryToken, setRetryToken] = useState(0)
  const [dims, setDims] = useState<{ w: number; h: number } | null>(
    () => threadMemory.imageDims.get(dimsCacheKey) ?? null
  )
  const [brokenKey, setBrokenKey] = useState<string | null>(null)

  const refreshToken = retryToken + (env.imageRefreshEpoch ?? 0) + invalidatedRev
  const immediateSrc =
    target.inlineSrc ||
    (resolvedPath
      ? env.imageSrc(resolvedPath, target.mime, target.name, refreshToken > 0 ? { cacheBust: refreshToken } : undefined)
      : "") ||
    null

  const requestKey = `${resolvedPath}::${target.mime}::${refreshToken}`
  const [fetched, setFetched] = useState<LoadState | null>(null)

  useEffect(() => {
    if (!active || immediateSrc || !resolvedPath) return
    if (!env.loadImage) {
      return
    }
    let alive = true
    const key = requestKey
    void env
      .loadImage(resolvedPath, target.mime, retryToken > 0 ? { force: true } : undefined)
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
  }, [active, env, immediateSrc, requestKey, resolvedPath, retryToken, target.mime])

  const effectiveSrc =
    immediateSrc ?? (fetched?.key === requestKey && fetched.status === "ready" ? fetched.url : null)

  const isLoading =
    active &&
    !immediateSrc &&
    Boolean(resolvedPath && env.loadImage) &&
    (fetched === null || fetched.key !== requestKey)

  const isBroken = brokenKey === requestKey
  const isError =
    isBroken ||
    (active &&
      !immediateSrc &&
      (!resolvedPath || !env.loadImage || (fetched?.key === requestKey && fetched.status === "error")))

  const openInSidePanel = () => {
    if (!target.path) return
    env.haptic?.("light")
    env.open({ kind: "file", path: target.path })
  }

  const openLightbox = () => {
    if (!effectiveSrc) return
    env.haptic?.("light")
    if (isNativeMobileBridgeActive()) {
      if (effectiveSrc.startsWith("aa-app://")) {
        nativeImageViewer({ title: target.name, path: resolvedPath || target.name })
      } else {
        void blobUrlToBase64(effectiveSrc).then((dataBase64) => {
          nativeImageViewer({
            title: target.name,
            path: resolvedPath || target.name,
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
          onSelect: openInSidePanel,
        },
        ...(!target.inlineSrc
          ? [
              {
                id: "refresh-image",
                label: t("common.refresh"),
                icon: "refresh" as const,
                onSelect: retryLoad,
              },
            ]
          : []),
        ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
        { type: "separator" },
        {
          id: "copy-path",
          label: t("panel.copyPath"),
          icon: "copy",
          onSelect: () => env.copy(target.path),
        },
      ],
    })
  }

  if (viewMode === "source" && hasSourceToggle && renderSource) {
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setViewMode("preview")}
            className="gap-1.5 text-muted-foreground hover:text-foreground"
          >
            <ImageIcon className="size-3.5" />
            <span>{t("conv.readImageViewPreview")}</span>
          </Button>
        </div>
        {renderSource()}
      </div>
    )
  }

  return (
    <>
      <div
        data-slot="read-image-preview"
        className="overflow-hidden rounded-lg border border-input bg-card/40 text-foreground dark:bg-input/30"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/50 px-2.5 py-1.5 text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            {target.path ? (
              <button
                type="button"
                onClick={openInSidePanel}
                onContextMenu={handleContextMenu}
                className="min-w-0 truncate font-mono font-normal text-foreground/90 underline-offset-3 hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                title={target.path}
              >
                {target.path}
              </button>
            ) : (
              <span className="min-w-0 truncate font-mono font-normal text-foreground/90">
                {target.name}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {dims && (
              <span className="px-1 text-[11px] text-muted-foreground/80 tabular-nums">
                {dims.w} × {dims.h}
              </span>
            )}
            {!target.inlineSrc && resolvedPath && (env.loadImage || Boolean(immediateSrc)) && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("common.refresh")}
                aria-busy={isLoading}
                title={t("common.refresh")}
                onClick={retryLoad}
              >
                <RefreshCwIcon className={cn("size-3.5", isLoading && "animate-spin")} />
              </Button>
            )}
            {effectiveSrc && !isError && (
              <>
                <Button
                  type="button"
                  variant={checkerboard ? "secondary" : "ghost"}
                  size="icon-xs"
                  aria-label={t("preview.imageCheckerboard")}
                  aria-pressed={checkerboard}
                  title={t("preview.imageCheckerboard")}
                  onClick={() => setCheckerboard((v) => !v)}
                >
                  <Grid2x2Icon className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("conv.readImageZoom", { name: target.name })}
                  title={t("conv.readImageZoom", { name: target.name })}
                  onClick={openLightbox}
                >
                  <Maximize2Icon className="size-3" />
                </Button>
              </>
            )}
            {hasSourceToggle && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setViewMode("source")}
                className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              >
                <Code2Icon className="size-3" />
                <span>{t("conv.readImageViewSource")}</span>
              </Button>
            )}
          </div>
        </div>

        <div className="p-2.5">
          {isLoading ? (
            dims ? (
              <div className="flex justify-start">
                <div
                  role="status"
                  aria-busy="true"
                  style={{
                    aspectRatio: `${dims.w} / ${dims.h}`,
                    width: `min(${dims.w}px, calc(18rem * ${dims.w} / ${dims.h}))`,
                  }}
                  className="flex max-h-72 max-w-full flex-col items-center justify-center gap-2 rounded-md border border-border/50 bg-muted/40 text-xs text-muted-foreground"
                >
                  <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin" />
                  <span>{t("conv.readImageLoading")}</span>
                </div>
              </div>
            ) : (
              <div
                role="status"
                aria-busy="true"
                className="flex h-40 w-full flex-col items-center justify-center gap-2 rounded-md bg-muted/40 text-xs text-muted-foreground"
              >
                <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin" />
                <span>{t("conv.readImageLoading")}</span>
              </div>
            )
          ) : isError || !effectiveSrc ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border/60 bg-muted/25 px-4 py-6 text-center">
              <ImageOffIcon aria-hidden="true" className="size-5 text-muted-foreground/80" />
              <div className="space-y-0.5">
                <p className="text-xs font-medium text-foreground/90">{t("conv.readImageFailed")}</p>
                <p className="text-[11px] text-muted-foreground">{t("conv.readImageFailedHint")}</p>
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
                {resolvedPath && (env.loadImage || Boolean(immediateSrc)) && (
                  <Button type="button" variant="outline" size="xs" onClick={retryLoad} className="gap-1.5">
                    <RefreshCwIcon className="size-3" />
                    <span>{t("wb.retry")}</span>
                  </Button>
                )}
                {target.path && (
                  <Button type="button" variant="ghost" size="xs" onClick={openInSidePanel} className="gap-1.5">
                    <FileIcon className="size-3" />
                    <span>{t("conv.readImageOpenFile")}</span>
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex justify-start">
              <button
                type="button"
                onClick={openLightbox}
                onContextMenu={handleContextMenu}
                aria-label={t("conv.readImageZoom", { name: target.name })}
                style={checkerboard ? CHECKERBOARD_STYLE : undefined}
                className={cn(
                  "group/read-img relative inline-flex max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-md border border-border/50 bg-background/50 transition-colors hover:border-border focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                )}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={effectiveSrc}
                  alt={target.name}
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
                  onError={() => {
                    setBrokenKey(requestKey)
                  }}
                  style={
                    dims
                      ? {
                          aspectRatio: `${dims.w} / ${dims.h}`,
                          width: `min(${dims.w}px, calc(18rem * ${dims.w} / ${dims.h}))`,
                        }
                      : undefined
                  }
                  className="block h-auto max-h-72 w-auto max-w-full object-contain select-none"
                />
              </button>
            </div>
          )}
        </div>
      </div>

      {effectiveSrc && !isError && (
        <Dialog open={zoomed} onOpenChange={setZoomed}>
          <DialogContent
            showCloseButton={false}
            className="flex max-h-[calc(100dvh-2rem)] w-[min(92vw,64rem)] max-w-[min(92vw,64rem)] flex-col gap-2 overflow-hidden p-2 sm:max-w-[min(92vw,64rem)]"
          >
            <DialogTitle className="sr-only">{target.name}</DialogTitle>
            <div
              style={checkerboard ? CHECKERBOARD_STYLE : undefined}
              className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden overscroll-contain rounded-[calc(var(--radius-card)-0.5rem)] bg-background/40"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={effectiveSrc}
                alt={target.name}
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
                {target.name}
                {dims ? ` · ${dims.w} × ${dims.h} px` : ""}
              </span>
              <div className="flex max-w-full shrink items-center gap-1">
                {!target.inlineSrc && resolvedPath && (env.loadImage || Boolean(immediateSrc)) && (
                  <Button
                    type="button"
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
                {target.path && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setZoomed(false)
                      openInSidePanel()
                    }}
                    className="min-w-0 max-w-full shrink sm:max-w-[55%]"
                  >
                    <FileIcon className="shrink-0" />
                    <span className="min-w-0 truncate">{target.path.split(/[\\/]/).slice(-2).join("/")}</span>
                  </Button>
                )}
              </div>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
})
