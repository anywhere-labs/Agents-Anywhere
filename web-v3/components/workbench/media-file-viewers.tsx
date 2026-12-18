"use client"

// Specialized file viewers for FilePreview (P1):
// - ImageFileViewer (raster images + safely rendered SVG via Blob URL, zoom/fit/1:1, checkerboard toggle, dimensions)
// - AudioFileViewer & VideoFileViewer (native HTML5 controls)
// - PdfFileViewer (iframe + open-in-new-tab fallback for mobile Safari/Chrome)
// - CsvTableViewer (semantic responsive sticky-header table per Modern Web Guidance)
// - JsonTreeViewer (collapsible interactive JSON tree with click-to-copy scalars)
// - DeviceMarkdownPreview (Markdown with relative local device image resolution over the tunnel)

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  ChevronDownIcon,
  ChevronRightIcon,
  Code2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  GlobeIcon,
  Grid2x2Icon,
  ImageOffIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  MusicIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ThreadEnvContext, useThreadEnv, type OpenTarget, type ThreadEnv } from "@/components/conversation/env"
import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { invalidateDeviceImage, useDeviceImageRevision } from "@/lib/attachments/previews"
import { resolveMarkdownLinkTarget } from "@/lib/file-refs"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { getMobileBridge } from "@/lib/mobile-embed/bridge"
import { dispatchAppRouteToMobileBridge } from "@/lib/nav-links"
import { getDesktopBridge, isDesktopApp, openDesktopTempPreview, openExternalUrl } from "@/lib/platform/desktop"
import { isUsableLocalPath, runOpenLocalPath } from "@/lib/platform/local-file-actions"
import {
  blobUrlToBase64,
  isNativeMobileBridgeActive,
  nativeImageViewer,
  nativeOpenFile,
  nativeOpenLink,
} from "@/lib/mobile-embed/native-ui"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { mimeOfPath, SVG_EXT } from "@/lib/workbench/file-lang"
import {
  appendCacheBustQuery,
  bytesOfReadResult,
  concatBytes,
  IMAGE_PDF_PREVIEW_MAX_BYTES,
  parseDelimitedTable,
  resolveRelativeDevicePath,
  RPC_READ_CHUNK_BYTES,
  sharedFilePreviewCache,
} from "@/lib/workbench/file-preview-utils"
import {
  clampImageZoom,
  computeFocalRatio,
  computeScrollCorrection,
  measureTouchPair,
  stepImageZoom,
  wheelDeltaToScaleFactor,
  type FocalPointAnchor,
} from "@/lib/workbench/image-zoom"
import { formatSize } from "@/lib/workbench/time"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const TRANSPARENT_IMAGE_EXT = /\.(png|svg|webp|gif|avif|ico)$/i
const GESTURE_CLICK_SUPPRESS_MS = 320

interface SafariGestureEvent extends UIEvent {
  scale: number
  clientX?: number
  clientY?: number
}

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 25%, transparent 25%), " +
    "linear-gradient(-45deg, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 25%, transparent 25%), " +
    "linear-gradient(45deg, transparent 75%, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 75%), " +
    "linear-gradient(-45deg, transparent 75%, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
}

// ── Image / SVG Viewer ────────────────────────────────────────────────────────────────────────────────────────────

export const ImageFileViewer = memo(function ImageFileViewer({
  blobUrl,
  name,
  path,
  className,
}: {
  blobUrl: string
  name: string
  path: string
  className?: string
}) {
  const { t } = useI18n()
  const [zoom, setZoom] = useState<"fit" | number>("fit")
  const [checkerboard, setCheckerboard] = useState(() => TRANSPARENT_IMAGE_EXT.test(path))
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const zoomRef = useRef<"fit" | number>(zoom)
  const dimsRef = useRef<{ w: number; h: number } | null>(dims)
  const fitScaleRef = useRef<number>(1)
  const pendingAnchorRef = useRef<FocalPointAnchor | null>(null)
  const lastGestureEndAtRef = useRef<number>(0)
  const touchPinchActiveRef = useRef<boolean>(false)
  const dragStateRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startScrollLeft: number
    startScrollTop: number
    moved: boolean
  } | null>(null)

  zoomRef.current = zoom
  dimsRef.current = dims

  useEffect(() => {
    setZoom("fit")
    setDims(null)
    setCheckerboard(TRANSPARENT_IMAGE_EXT.test(path))
    pendingAnchorRef.current = null
    fitScaleRef.current = 1
  }, [blobUrl, path])

  const measureFitScale = useCallback((): number => {
    const d = dimsRef.current
    const stage = stageRef.current
    const img = imgRef.current
    if (d && d.w > 0 && d.h > 0) {
      if (zoomRef.current === "fit" && img) {
        const rect = img.getBoundingClientRect()
        if (rect.width > 0) {
          fitScaleRef.current = rect.width / d.w
          return fitScaleRef.current
        }
      }
      if (stage) {
        const availW = Math.max(32, stage.clientWidth - 32)
        const availH = Math.max(32, stage.clientHeight - 32)
        const computed = Math.min(1, availW / d.w, availH / d.h)
        if (Number.isFinite(computed) && computed > 0) {
          fitScaleRef.current = computed
          return computed
        }
      }
    }
    return fitScaleRef.current || 1
  }, [])

  const getCurrentScale = useCallback((): number => {
    if (typeof zoomRef.current === "number") return zoomRef.current
    return measureFitScale()
  }, [measureFitScale])

  const applyZoomAnchored = useCallback(
    (nextScale: number, anchor?: FocalPointAnchor | null) => {
      const fitScale = measureFitScale()
      const clamped = clampImageZoom(nextScale, fitScale)
      if (anchor) {
        pendingAnchorRef.current = anchor
      }
      zoomRef.current = clamped
      setZoom(clamped)
    },
    [measureFitScale]
  )

  const anchorAtClientPoint = useCallback(
    (clientX: number, clientY: number, targetX = clientX, targetY = clientY): FocalPointAnchor | null => {
      const img = imgRef.current
      if (!img) return null
      const ratio = computeFocalRatio(clientX, clientY, img.getBoundingClientRect())
      if (!ratio) return null
      return { u: ratio.u, v: ratio.v, targetX, targetY }
    },
    []
  )

  const anchorAtStageCenter = useCallback((): FocalPointAnchor | null => {
    const stage = stageRef.current
    if (!stage) return null
    const rect = stage.getBoundingClientRect()
    return anchorAtClientPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
  }, [anchorAtClientPoint])

  // Apply focal-point scroll correction synchronously before paint so zooming around the
  // cursor or two-finger pinch midpoint never jumps or drifts.
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current
    if (!anchor) return
    pendingAnchorRef.current = null
    const stage = stageRef.current
    const img = imgRef.current
    if (!stage || !img) return
    const { dx, dy } = computeScrollCorrection(anchor, img.getBoundingClientRect())
    if (Math.abs(dx) > 0.25) stage.scrollLeft += dx
    if (Math.abs(dy) > 0.25) stage.scrollTop += dy
  }, [zoom, dims])

  const zoomIn = useCallback(() => {
    const fitScale = measureFitScale()
    const current = getCurrentScale()
    const next = stepImageZoom(current, "in", fitScale)
    applyZoomAnchored(next, anchorAtStageCenter())
  }, [anchorAtStageCenter, applyZoomAnchored, getCurrentScale, measureFitScale])

  const zoomOut = useCallback(() => {
    const fitScale = measureFitScale()
    const current = getCurrentScale()
    const next = stepImageZoom(current, "out", fitScale)
    applyZoomAnchored(next, anchorAtStageCenter())
  }, [anchorAtStageCenter, applyZoomAnchored, getCurrentScale, measureFitScale])

  // Non-passive DOM listeners so `preventDefault()` actually blocks browser/Electron page zoom
  // on trackpad pinch (wheel+ctrlKey), Safari gesture events, and mobile two-finger touch pinch.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const factor = wheelDeltaToScaleFactor(e.deltaY, e.deltaMode)
      if (factor === 1) return
      const current = getCurrentScale()
      const anchor = anchorAtClientPoint(e.clientX, e.clientY)
      applyZoomAnchored(current * factor, anchor)
    }

    let pinchStart: {
      distance: number
      scale: number
      focal: { u: number; v: number } | null
    } | null = null

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        e.preventDefault()
        e.stopPropagation()
        touchPinchActiveRef.current = true
        const pair = measureTouchPair(e.touches[0]!, e.touches[1]!)
        const img = imgRef.current
        pinchStart = {
          distance: Math.max(1, pair.distance),
          scale: getCurrentScale(),
          focal: img ? computeFocalRatio(pair.midX, pair.midY, img.getBoundingClientRect()) : null,
        }
      } else if (e.touches.length > 2) {
        e.preventDefault()
        e.stopPropagation()
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !pinchStart) return
      e.preventDefault()
      e.stopPropagation()
      const pair = measureTouchPair(e.touches[0]!, e.touches[1]!)
      if (pair.distance <= 0) return
      const nextScale = pinchStart.scale * (pair.distance / pinchStart.distance)
      const anchor = pinchStart.focal
        ? { u: pinchStart.focal.u, v: pinchStart.focal.v, targetX: pair.midX, targetY: pair.midY }
        : anchorAtClientPoint(pair.midX, pair.midY)
      applyZoomAnchored(nextScale, anchor)
    }

    const endTouchPinch = (e: TouchEvent) => {
      if (pinchStart && e.touches.length < 2) {
        pinchStart = null
        touchPinchActiveRef.current = false
        lastGestureEndAtRef.current = Date.now()
      }
    }

    let safariGestureStart: {
      scale: number
      focal: { u: number; v: number } | null
      clientX: number
      clientY: number
    } | null = null

    const onGestureStart = (raw: Event) => {
      const e = raw as SafariGestureEvent
      e.preventDefault()
      // On iOS Safari, two-finger touchmove already drives the pinch; only prevent page zoom.
      if (touchPinchActiveRef.current) return
      const rect = stage.getBoundingClientRect()
      const clientX = typeof e.clientX === "number" && e.clientX > 0 ? e.clientX : rect.left + rect.width / 2
      const clientY = typeof e.clientY === "number" && e.clientY > 0 ? e.clientY : rect.top + rect.height / 2
      const img = imgRef.current
      safariGestureStart = {
        scale: getCurrentScale(),
        focal: img ? computeFocalRatio(clientX, clientY, img.getBoundingClientRect()) : null,
        clientX,
        clientY,
      }
    }

    const onGestureChange = (raw: Event) => {
      const e = raw as SafariGestureEvent
      e.preventDefault()
      if (touchPinchActiveRef.current || !safariGestureStart) return
      if (!Number.isFinite(e.scale) || e.scale <= 0) return
      const clientX =
        typeof e.clientX === "number" && e.clientX > 0 ? e.clientX : safariGestureStart.clientX
      const clientY =
        typeof e.clientY === "number" && e.clientY > 0 ? e.clientY : safariGestureStart.clientY
      const anchor = safariGestureStart.focal
        ? { u: safariGestureStart.focal.u, v: safariGestureStart.focal.v, targetX: clientX, targetY: clientY }
        : anchorAtClientPoint(clientX, clientY)
      applyZoomAnchored(safariGestureStart.scale * e.scale, anchor)
    }

    const onGestureEnd = (raw: Event) => {
      raw.preventDefault()
      if (safariGestureStart) {
        safariGestureStart = null
        lastGestureEndAtRef.current = Date.now()
      }
    }

    stage.addEventListener("wheel", onWheel, { passive: false })
    stage.addEventListener("touchstart", onTouchStart, { passive: false })
    stage.addEventListener("touchmove", onTouchMove, { passive: false })
    stage.addEventListener("touchend", endTouchPinch, { passive: true })
    stage.addEventListener("touchcancel", endTouchPinch, { passive: true })
    stage.addEventListener("gesturestart", onGestureStart, { passive: false })
    stage.addEventListener("gesturechange", onGestureChange, { passive: false })
    stage.addEventListener("gestureend", onGestureEnd, { passive: false })
    return () => {
      stage.removeEventListener("wheel", onWheel)
      stage.removeEventListener("touchstart", onTouchStart)
      stage.removeEventListener("touchmove", onTouchMove)
      stage.removeEventListener("touchend", endTouchPinch)
      stage.removeEventListener("touchcancel", endTouchPinch)
      stage.removeEventListener("gesturestart", onGestureStart)
      stage.removeEventListener("gesturechange", onGestureChange)
      stage.removeEventListener("gestureend", onGestureEnd)
    }
  }, [anchorAtClientPoint, applyZoomAnchored, getCurrentScale])

  const handleMousePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "mouse" || e.button !== 0 || zoomRef.current === "fit") return
    const stage = stageRef.current
    if (!stage) return
    if (stage.scrollWidth <= stage.clientWidth + 1 && stage.scrollHeight <= stage.clientHeight + 1) return
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startScrollLeft: stage.scrollLeft,
      startScrollTop: stage.scrollTop,
      moved: false,
    }
    stage.setPointerCapture?.(e.pointerId)
    setDragging(true)
  }, [])

  const handleMousePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    const stage = stageRef.current
    if (!drag || !stage || drag.pointerId !== e.pointerId) return
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) drag.moved = true
    stage.scrollLeft = drag.startScrollLeft - dx
    stage.scrollTop = drag.startScrollTop - dy
  }, [])

  const endMouseDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    if (drag.moved) lastGestureEndAtRef.current = Date.now()
    dragStateRef.current = null
    stageRef.current?.releasePointerCapture?.(e.pointerId)
    setDragging(false)
  }, [])

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (isNativeMobileBridgeActive()) return
      if (zoomRef.current === "fit") {
        const fitScale = measureFitScale()
        const targetScale = fitScale < 0.85 ? 1 : Math.min(4, fitScale * 2)
        applyZoomAnchored(targetScale, anchorAtClientPoint(e.clientX, e.clientY))
      } else {
        setZoom("fit")
      }
    },
    [anchorAtClientPoint, applyZoomAnchored, measureFitScale]
  )

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {dims ? `${dims.w} × ${dims.h} px` : "—"}
        </span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.imageZoomOut")}
            title={t("preview.imageZoomOut")}
            onClick={zoomOut}
          >
            <ZoomOutIcon className="size-3.5" />
          </Button>
          <button
            type="button"
            onClick={() => {
              if (zoomRef.current === "fit") {
                applyZoomAnchored(1, anchorAtStageCenter())
              } else {
                setZoom("fit")
              }
            }}
            title={zoom === "fit" ? t("preview.imageActualSize") : t("preview.imageFit")}
            className="inline-flex h-6 min-w-12 cursor-pointer items-center justify-center rounded-md px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums transition-colors hover:bg-secondary hover:text-foreground"
          >
            {zoom === "fit" ? t("preview.imageFit") : `${Math.round(zoom * 100)}%`}
          </button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.imageZoomIn")}
            title={t("preview.imageZoomIn")}
            onClick={zoomIn}
          >
            <ZoomInIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant={zoom === "fit" ? "secondary" : "ghost"}
            size="icon-xs"
            aria-label={t("preview.imageFit")}
            title={t("preview.imageFit")}
            onClick={() => setZoom("fit")}
          >
            <Maximize2Icon className="size-3" />
          </Button>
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
        </div>
      </div>

      <div
        ref={stageRef}
        data-slot="image-viewer-stage"
        data-base-ui-swipe-ignore=""
        onDoubleClick={handleDoubleClick}
        onPointerDown={handleMousePointerDown}
        onPointerMove={handleMousePointerMove}
        onPointerUp={endMouseDrag}
        onPointerCancel={endMouseDrag}
        style={{ touchAction: "pan-x pan-y" }}
        className={cn(
          "flex min-h-0 flex-1 overflow-auto overscroll-contain p-4",
          zoom === "fit" ? "items-center justify-center" : "items-start justify-start",
          zoom !== "fit" && (dragging ? "cursor-grabbing" : "cursor-grab")
        )}
      >
        <div
          style={checkerboard ? CHECKERBOARD_STYLE : undefined}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-xl transition-colors",
            zoom === "fit" ? "max-h-full max-w-full" : "m-auto",
            checkerboard && "border border-border/50 p-1"
          )}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={imgRef}
            src={blobUrl}
            alt={name}
            draggable={false}
            onClick={() => {
              if (Date.now() - lastGestureEndAtRef.current < GESTURE_CLICK_SUPPRESS_MS) return
              if (!isNativeMobileBridgeActive()) return
              void blobUrlToBase64(blobUrl).then((dataBase64) => {
                nativeImageViewer({
                  title: name,
                  path,
                  ...(dataBase64 ? { dataBase64 } : {}),
                })
              })
            }}
            onLoad={(e) => {
              const img = e.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight })
              } else {
                const rect = img.getBoundingClientRect()
                if (rect.width > 0 && rect.height > 0) {
                  setDims({ w: Math.round(rect.width), h: Math.round(rect.height) })
                }
              }
            }}
            style={
              zoom === "fit"
                ? undefined
                : dims
                  ? {
                      width: Math.max(16, Math.round(dims.w * zoom)),
                      height: Math.max(16, Math.round(dims.h * zoom)),
                      maxWidth: "none",
                      maxHeight: "none",
                    }
                  : { transform: `scale(${zoom})`, transformOrigin: "top left" }
            }
            className={cn(
              "rounded-lg select-none",
              zoom === "fit" ? "max-h-[calc(100dvh-14rem)] max-w-full object-contain" : "block"
            )}
          />
        </div>
      </div>
    </div>
  )
})

// ── Audio & Video Viewers ─────────────────────────────────────────────────────────────────────────────────────────

export function AudioFileViewer({
  blobUrl,
  name,
  size,
}: {
  blobUrl: string
  name: string
  size: number
}) {
  return (
    <div className="flex min-h-56 flex-1 flex-col items-center justify-center gap-4 rounded-2xl bg-background p-6 text-center">
      <div className="flex size-14 items-center justify-center rounded-2xl bg-secondary/70 text-foreground">
        <MusicIcon className="size-6 stroke-[1.75]" aria-hidden />
      </div>
      <div className="max-w-full space-y-0.5">
        <p className="truncate text-sm font-medium text-foreground">{name}</p>
        <p className="text-xs text-muted-foreground tabular-nums">{formatSize(size)}</p>
      </div>
      <audio controls preload="metadata" src={blobUrl} className="w-full max-w-md" />
    </div>
  )
}

export function VideoFileViewer({
  blobUrl,
  name,
}: {
  blobUrl: string
  name: string
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-2xl bg-black/95 p-2">
      <video
        controls
        playsInline
        preload="metadata"
        src={blobUrl}
        aria-label={name}
        className="max-h-full max-w-full rounded-xl"
      />
    </div>
  )
}

// ── PDF Viewer ────────────────────────────────────────────────────────────────────────────────────────────────────

export function PdfFileViewer({
  blobUrl,
  blob,
  name,
  localPath,
  isLocalDesktop,
  onDownload,
  downloading,
}: {
  blobUrl: string
  blob?: Blob | null
  name: string
  localPath?: string
  isLocalDesktop?: boolean
  onDownload: () => void
  downloading?: boolean
}) {
  const { t } = useI18n()
  const [openingExternal, setOpeningExternal] = useState(false)

  const desktop = isDesktopApp()
  const canOpenDesktopLocal = Boolean(desktop && isLocalDesktop && isUsableLocalPath(localPath))
  const canOpenDesktopTemp = Boolean(
    desktop && !canOpenDesktopLocal && blob && getDesktopBridge()?.files?.openTempPreview
  )
  const showExternalOpen = !desktop || canOpenDesktopLocal || canOpenDesktopTemp

  const handleOpenExternal = useCallback(async () => {
    if (isNativeMobileBridgeActive()) {
      if (localPath) {
        nativeOpenFile("", localPath)
      } else {
        nativeOpenLink(blobUrl)
      }
      return
    }
    if (canOpenDesktopLocal && localPath) {
      await runOpenLocalPath(localPath, t)
      return
    }
    if (canOpenDesktopTemp && blob) {
      setOpeningExternal(true)
      try {
        const res = await openDesktopTempPreview(name.toLowerCase().endsWith(".pdf") ? name : `${name}.pdf`, blob)
        if (!res.ok) {
          toast.error(t("localFile.openFailed", { error: res.error || "unknown" }))
        }
      } finally {
        setOpeningExternal(false)
      }
      return
    }
    window.open(blobUrl, "_blank", "noopener,noreferrer")
  }, [blob, blobUrl, canOpenDesktopLocal, canOpenDesktopTemp, localPath, name, t])

  return (
    <div
      data-slot="pdf-file-viewer"
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">{t("panel.pdf")}</span>
        <div className="flex items-center gap-1.5">
          {showExternalOpen && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={openingExternal}
              onClick={() => void handleOpenExternal()}
            >
              {openingExternal ? (
                <LoaderCircleIcon className="size-3 animate-spin" />
              ) : (
                <ExternalLinkIcon className="size-3" />
              )}
              {desktop ? t("localFile.openDefault") : t("preview.pdfOpenNewTab")}
            </Button>
          )}
          <Button type="button" variant="ghost" size="xs" disabled={downloading} onClick={onDownload}>
            <DownloadIcon className="size-3" />
            {t("attach.download")}
          </Button>
        </div>
      </div>
      <iframe
        src={blobUrl}
        title={name}
        className="min-h-[60vh] w-full flex-1 bg-background"
      />
    </div>
  )
}

// ── Sandboxed HTML Viewer ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Isolated opaque-origin sandbox policy for HTML previews.
 * Strictly omits `allow-same-origin`, `allow-top-navigation`, and `allow-modals` so previewed HTML can never
 * read parent DOM, `window.aaDesktop`, `localStorage`, IndexedDB vaults, or cookies on either Desktop or Web.
 */
export const HTML_PREVIEW_SANDBOX_SCRIPTS =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"
export const HTML_PREVIEW_SANDBOX_STATIC = ""

export const HtmlFileViewer = memo(function HtmlFileViewer({
  content,
  name,
  localPath,
  isLocalDesktop,
  externalReloadNonce = 0,
  eof = true,
  loadedBytes,
  totalBytes,
  loadingMore,
  onLoadMore,
  className,
}: {
  content: string
  name: string
  localPath?: string
  isLocalDesktop?: boolean
  externalReloadNonce?: number
  eof?: boolean
  loadedBytes?: number
  totalBytes?: number
  loadingMore?: boolean
  onLoadMore?: () => void
  className?: string
}) {
  const { t } = useI18n()
  const [allowScripts, setAllowScripts] = useState(true)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [expanded, setExpanded] = useState(false)

  const sandboxAttr = allowScripts ? HTML_PREVIEW_SANDBOX_SCRIPTS : HTML_PREVIEW_SANDBOX_STATIC
  const canOpenLocalBrowser = Boolean(isLocalDesktop && isUsableLocalPath(localPath))
  const frameKey = `${allowScripts ? "js" : "static"}:${reloadNonce}:${externalReloadNonce}`

  return (
    <div
      data-slot="html-file-viewer"
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <ShieldCheckIcon className="size-3.5 shrink-0 text-success/80" aria-hidden />
          <span className="truncate font-medium">
            {allowScripts ? t("preview.htmlSandboxed") : t("preview.htmlStatic")}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant={allowScripts ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={allowScripts}
            aria-label={allowScripts ? t("preview.htmlScriptsOn") : t("preview.htmlScriptsOff")}
            title={t("preview.htmlToggleScripts")}
            onClick={() => {
              setAllowScripts((v) => !v)
              setReloadNonce((n) => n + 1)
            }}
          >
            <Code2Icon className="size-3" />
            JS
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.reloadFile")}
            title={t("preview.reloadFile")}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.htmlFullscreen")}
            title={t("preview.htmlFullscreen")}
            onClick={() => setExpanded(true)}
          >
            <Maximize2Icon className="size-3.5" />
          </Button>
          {canOpenLocalBrowser && localPath && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title={t("preview.htmlOpenBrowser")}
              onClick={() => void runOpenLocalPath(localPath, t)}
            >
              <ExternalLinkIcon className="size-3" />
              {t("preview.htmlOpenBrowser")}
            </Button>
          )}
        </div>
      </div>

      <iframe
        key={frameKey}
        srcDoc={content}
        sandbox={sandboxAttr}
        referrerPolicy="no-referrer"
        title={name}
        className="min-h-[60vh] w-full flex-1 bg-white"
      />

      {!eof && onLoadMore && loadedBytes !== undefined && totalBytes !== undefined && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-card/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="tabular-nums">
            {t("preview.loadedPartial", { loaded: formatSize(loadedBytes), total: formatSize(totalBytes) })}
          </span>
          <Button type="button" variant="outline" size="xs" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore && <LoaderCircleIcon className="size-3 animate-spin" />}
            {loadingMore ? t("preview.loadingMore") : t("preview.loadMore")}
          </Button>
        </div>
      )}

      {expanded && (
        <Dialog open onOpenChange={setExpanded}>
          <DialogContent className="flex h-[86dvh] max-w-[92vw] flex-col gap-3 p-4 sm:max-w-[92vw]">
            <DialogHeader className="shrink-0 pr-8">
              <DialogTitle className="flex items-center gap-2 truncate text-sm font-medium">
                <GlobeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate font-mono">{name}</span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
                  <ShieldCheckIcon className="size-3 text-success/80" aria-hidden />
                  {allowScripts ? t("preview.htmlSandboxed") : t("preview.htmlStatic")}
                </span>
              </DialogTitle>
            </DialogHeader>
            <iframe
              key={`expanded:${frameKey}`}
              srcDoc={content}
              sandbox={sandboxAttr}
              referrerPolicy="no-referrer"
              title={name}
              className="min-h-0 w-full flex-1 rounded-xl border border-border/60 bg-white"
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
})

// ── CSV / TSV Table Viewer ────────────────────────────────────────────────────────────────────────────────────────

export const CsvTableViewer = memo(function CsvTableViewer({
  text,
  path,
  className,
}: {
  text: string
  path: string
  className?: string
}) {
  const { t } = useI18n()
  const delimiter: "," | "\t" = /\.tsv$/i.test(path) ? "\t" : ","
  const table = useMemo(() => parseDelimitedTable(text, delimiter), [delimiter, text])

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5 text-[11px] text-muted-foreground tabular-nums">
        <span>{t("preview.tableSummary", { rows: table.rows.length, cols: table.totalColumns })}</span>
        {table.truncatedRows && <span>{t("preview.tableTruncated", { rows: table.rows.length })}</span>}
      </div>
      <div
        role="region"
        tabIndex={0}
        aria-label={path}
        className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] outline-none focus-visible:ring-1 focus-visible:ring-ring/30"
      >
        <table className="w-max min-w-full border-separate border-spacing-0 text-left font-mono text-xs">
          <thead className="sticky top-0 z-20 bg-card">
            <tr>
              <th
                scope="col"
                className="sticky left-0 z-30 border-r border-b border-border/70 bg-card px-2.5 py-2 text-right text-[11px] font-medium text-muted-foreground tabular-nums select-none"
              >
                #
              </th>
              {Array.from({ length: table.totalColumns }, (_, colIdx) => (
                <th
                  key={colIdx}
                  scope="col"
                  className="max-w-72 truncate border-r border-b border-border/70 bg-card px-3 py-2 font-sans text-xs font-medium text-foreground last:border-r-0"
                  title={table.headers[colIdx] ?? ""}
                >
                  {table.headers[colIdx] || `Col ${colIdx + 1}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="hover:bg-surface-hover/50">
                <th
                  scope="row"
                  className="sticky left-0 z-10 border-r border-b border-border/40 bg-background/95 px-2.5 py-1.5 text-right text-[11px] font-normal text-muted-foreground/75 tabular-nums select-none"
                >
                  {rowIdx + 1}
                </th>
                {Array.from({ length: table.totalColumns }, (_, colIdx) => {
                  const val = row[colIdx] ?? ""
                  return (
                    <td
                      key={colIdx}
                      title={val.length > 48 ? val : undefined}
                      className="max-w-80 truncate border-r border-b border-border/40 px-3 py-1.5 text-foreground/90 last:border-r-0"
                    >
                      {val}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
})

// ── Interactive JSON Tree Viewer ──────────────────────────────────────────────────────────────────────────────────

function JsonNode({
  label,
  value,
  depth,
  defaultExpandedDepth,
  onCopyScalar,
}: {
  label?: string
  value: unknown
  depth: number
  defaultExpandedDepth: number
  onCopyScalar: (text: string) => void
}) {
  const { t } = useI18n()
  const isArr = Array.isArray(value)
  const isObj = !isArr && value !== null && typeof value === "object"
  const [open, setOpen] = useState(depth < defaultExpandedDepth)

  if (!isArr && !isObj) {
    let rendered: React.ReactNode
    let rawCopy: string
    if (typeof value === "string") {
      rawCopy = value
      rendered = <span className="break-all text-success">&quot;{value}&quot;</span>
    } else if (typeof value === "number") {
      rawCopy = String(value)
      rendered = <span className="text-series-1">{rawCopy}</span>
    } else if (typeof value === "boolean") {
      rawCopy = String(value)
      rendered = <span className="text-warning">{rawCopy}</span>
    } else {
      rawCopy = "null"
      rendered = <span className="italic text-muted-foreground">null</span>
    }
    return (
      <div
        className="flex items-baseline gap-1.5 rounded px-1 py-0.5 font-mono text-xs leading-5 hover:bg-surface-hover/50"
        style={{ paddingLeft: depth * 16 + 18 }}
      >
        {label !== undefined && (
          <span className="shrink-0 text-foreground/85">
            {label}
            <span className="text-muted-foreground">:</span>
          </span>
        )}
        <button
          type="button"
          onClick={() => onCopyScalar(rawCopy)}
          title={rawCopy}
          className="min-w-0 cursor-pointer text-left hover:underline"
        >
          {rendered}
        </button>
      </div>
    )
  }

  const entries: Array<[string, unknown]> = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v])
    : Object.entries(value as Record<string, unknown>)

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{ paddingLeft: depth * 16 + 4 }}
        className="flex w-full cursor-pointer items-center gap-1 rounded py-0.5 pr-2 text-left font-mono text-xs leading-5 hover:bg-surface-hover/60"
      >
        {open ? (
          <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
        )}
        {label !== undefined && (
          <span className="text-foreground/90">
            {label}
            <span className="text-muted-foreground">:</span>
          </span>
        )}
        <span className="text-muted-foreground">{isArr ? "[" : "{"}</span>
        {!open && (
          <span className="text-[11px] text-muted-foreground/80">
            {isArr
              ? t("preview.jsonItems", { count: entries.length })
              : t("preview.jsonKeys", { count: entries.length })}
          </span>
        )}
        {!open && <span className="text-muted-foreground">{isArr ? "]" : "}"}</span>}
      </button>
      {open && (
        <div>
          {entries.map(([k, v]) => (
            <JsonNode
              key={k}
              label={isArr ? `[${k}]` : k}
              value={v}
              depth={depth + 1}
              defaultExpandedDepth={defaultExpandedDepth}
              onCopyScalar={onCopyScalar}
            />
          ))}
          <div
            className="font-mono text-xs leading-5 text-muted-foreground"
            style={{ paddingLeft: depth * 16 + 18 }}
          >
            {isArr ? "]" : "}"}
          </div>
        </div>
      )}
    </div>
  )
}

export const JsonTreeViewer = memo(function JsonTreeViewer({
  value,
  className,
}: {
  value: unknown
  className?: string
}) {
  const { t } = useI18n()
  const [depthKey, setDepthKey] = useState<{ nonce: number; depth: number }>({ nonce: 0, depth: 2 })
  const copyScalar = useCallback(
    (raw: string) => {
      void navigator.clipboard
        ?.writeText(raw)
        .then(() => toast.success(t("common.copied")))
        .catch(() => toast.error(t("common.copyFailed")))
    },
    [t]
  )

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}>
      <div className="flex shrink-0 items-center justify-end gap-1.5 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setDepthKey((s) => ({ nonce: s.nonce + 1, depth: 8 }))}
        >
          {t("preview.expandAll")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setDepthKey((s) => ({ nonce: s.nonce + 1, depth: 1 }))}
        >
          {t("preview.collapseAll")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] p-3">
        <JsonNode
          key={depthKey.nonce}
          value={value}
          depth={0}
          defaultExpandedDepth={depthKey.depth}
          onCopyScalar={copyScalar}
        />
      </div>
    </div>
  )
})

// ── Markdown Preview with Relative Device Image Resolution ────────────────────────────────────────────────────────

function DeviceRelativeImage({
  src,
  alt,
  basePath,
  tunnelManager,
  device,
  refreshNonce = 0,
  className,
}: {
  src?: string
  alt?: string
  basePath: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  refreshNonce?: number
  className?: string
}) {
  const { t } = useI18n()
  const resolvedPath = useMemo(
    () => (src ? resolveRelativeDevicePath(basePath, src) : null),
    [basePath, src]
  )
  const invalidatedRev = useDeviceImageRevision(resolvedPath)
  const [localRetry, setLocalRetry] = useState(0)
  const effectiveRefresh = refreshNonce + localRetry + invalidatedRev
  const forceReload = refreshNonce + localRetry > 0
  const [loadState, setLoadState] = useState<{ path: string; url?: string; failed?: boolean } | null>(null)

  useEffect(() => {
    if (!resolvedPath || !tunnelManager || !device || device.presence !== "online") return
    let alive = true
    let createdUrl: string | null = null

    const replaceUrl = (nextUrl: string) => {
      if (createdUrl) URL.revokeObjectURL(createdUrl)
      createdUrl = nextUrl
      setLoadState({ path: resolvedPath, url: nextUrl })
    }

    const toUrlFromResult = (res: { encoding: "utf8" | "base64"; content: string; eof: boolean }) => {
      if (!res.eof) return null
      const mime = mimeOfPath(resolvedPath)
      const blob =
        SVG_EXT.test(resolvedPath) && res.encoding === "utf8"
          ? new Blob([res.content], { type: "image/svg+xml;charset=utf-8" })
          : new Blob([bytesOfReadResult(res as Parameters<typeof bytesOfReadResult>[0]) as BlobPart], { type: mime })
      return URL.createObjectURL(blob)
    }

    const fetchFreshImage = async (hadCached: boolean) => {
      try {
        const first = await tunnelManager.readFile(device, resolvedPath, { maxBytes: RPC_READ_CHUNK_BYTES })
        if (!alive) return
        if (first.size > IMAGE_PDF_PREVIEW_MAX_BYTES) {
          if (!hadCached) setLoadState({ path: resolvedPath, failed: true })
          return
        }
        if (first.eof) {
          sharedFilePreviewCache.set(device.id, resolvedPath, first)
          const url = toUrlFromResult(first)
          if (url) replaceUrl(url)
          else if (!hadCached) setLoadState({ path: resolvedPath, failed: true })
          return
        }
        const chunks: Uint8Array[] = [bytesOfReadResult(first)]
        let offset = first.offset + first.bytes_read
        let lastEof: boolean = first.eof
        while (!lastEof && offset < first.size && offset < IMAGE_PDF_PREVIEW_MAX_BYTES) {
          const next = await tunnelManager.readFile(device, resolvedPath, {
            offsetBytes: offset,
            maxBytes: RPC_READ_CHUNK_BYTES,
          })
          if (!alive) return
          if (next.bytes_read === 0) break
          chunks.push(bytesOfReadResult(next))
          offset += next.bytes_read
          lastEof = next.eof
        }
        if (!lastEof) {
          if (!hadCached) setLoadState({ path: resolvedPath, failed: true })
          return
        }
        const bytes = concatBytes(chunks)
        const mime = mimeOfPath(resolvedPath)
        replaceUrl(URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime })))
      } catch {
        if (alive && !hadCached) setLoadState({ path: resolvedPath, failed: true })
      }
    }

    if (forceReload) {
      sharedFilePreviewCache.delete(device.id, resolvedPath)
      queueMicrotask(() => {
        if (alive) setLoadState({ path: resolvedPath })
      })
      void fetchFreshImage(false)
      return () => {
        alive = false
        if (createdUrl) URL.revokeObjectURL(createdUrl)
      }
    }

    const cached = sharedFilePreviewCache.get(device.id, resolvedPath)
    if (cached) {
      const url = toUrlFromResult(cached.result)
      if (url) {
        createdUrl = url
        queueMicrotask(() => {
          if (alive) setLoadState({ path: resolvedPath, url })
        })
        // Background freshness check: if the image changed on disk since cached, seamlessly swap to fresh bytes.
        void tunnelManager
          .statFile(device, resolvedPath)
          .then((stat) => {
            if (!alive) return
            if (stat.mtime !== cached.mtime || stat.size !== cached.size) {
              sharedFilePreviewCache.delete(device.id, resolvedPath)
              void fetchFreshImage(true)
            }
          })
          .catch(() => undefined)
        return () => {
          alive = false
          if (createdUrl) URL.revokeObjectURL(createdUrl)
        }
      }
    }

    void fetchFreshImage(false)

    return () => {
      alive = false
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [device, effectiveRefresh, forceReload, resolvedPath, tunnelManager])

  const blobUrl = loadState?.path === resolvedPath ? (loadState.url ?? null) : null
  const failed = loadState?.path === resolvedPath ? Boolean(loadState.failed) : false

  if (!resolvedPath) {
    if (!src) return null
    const remoteSrc = effectiveRefresh > 0 ? appendCacheBustQuery(src, effectiveRefresh) : src
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={remoteSrc}
        alt={alt ?? ""}
        referrerPolicy="no-referrer"
        loading="lazy"
        decoding="async"
        className={cn("max-w-full rounded-xl", className)}
      />
    )
  }

  if (failed) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-muted/60 px-2.5 py-1 text-xs text-muted-foreground">
        <ImageOffIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{alt || src}</span>
        <button
          type="button"
          onClick={() => {
            if (device) {
              sharedFilePreviewCache.delete(device.id, resolvedPath)
              invalidateDeviceImage(device.id, resolvedPath)
            }
            setLoadState({ path: resolvedPath })
            setLocalRetry((n) => n + 1)
          }}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          <RefreshCwIcon className="size-3" aria-hidden />
          <span>{t("wb.retry")}</span>
        </button>
      </span>
    )
  }

  if (!blobUrl) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground">
        <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
        <span className="truncate">{alt || src}</span>
      </span>
    )
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={blobUrl} alt={alt ?? ""} className={cn("max-w-full rounded-xl", className)} />
  )
}

export const DeviceMarkdownPreview = memo(function DeviceMarkdownPreview({
  content,
  path,
  cwd,
  tunnelManager,
  device,
  refreshNonce = 0,
  onOpenPath,
  threadEnv,
}: {
  content: string
  path: string
  cwd?: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  /** Monotonic counter bumped when the parent FilePreview is manually refreshed so embedded images bypass cache. */
  refreshNonce?: number
  onOpenPath?: (path: string, line?: number) => void
  threadEnv?: ThreadEnv
}) {
  const parentEnv = useThreadEnv()
  const { navigateAppRoute } = useWorkbenchUi()
  const baseEnv = threadEnv ?? parentEnv

  const markdownEnv = useMemo<ThreadEnv>(
    () => ({
      ...baseEnv,
      imageRefreshEpoch: (baseEnv.imageRefreshEpoch ?? 0) + refreshNonce,
      sessionMeta: baseEnv.sessionMeta ?? (cwd ? { id: "", agent: "", cwd, title: "" } : undefined),
      open: (target: OpenTarget) => {
        const resolved = resolveMarkdownLinkTarget(target, path, cwd, resolveRelativeDevicePath)
        if (resolved.kind === "url") {
          if (resolved.url.startsWith("#")) return
          if (threadEnv) {
            threadEnv.open(resolved)
          } else if (isNativeMobileBridgeActive()) {
            nativeOpenLink(resolved.url)
          } else {
            openExternalUrl(resolved.url)
          }
          return
        }
        if (resolved.kind === "app_route") {
          if (threadEnv) {
            threadEnv.open(resolved)
          } else if (isNativeMobileBridgeActive()) {
            dispatchAppRouteToMobileBridge(getMobileBridge(), resolved.route)
          } else {
            navigateAppRoute(resolved.route)
          }
          return
        }
        if (resolved.kind === "drive") {
          baseEnv.open(resolved)
          return
        }
        const openResolvedFile = (filePath: string, line?: number) => {
          if (!filePath) return
          if (onOpenPath) {
            onOpenPath(filePath, line)
          } else if (threadEnv) {
            threadEnv.open({ kind: "file", path: filePath, ...(line !== undefined ? { line } : {}) })
          }
        }
        if (
          resolved.docRelativePath &&
          tunnelManager &&
          device &&
          device.presence === "online"
        ) {
          const docPath = resolved.docRelativePath
          void tunnelManager
            .statFile(device, docPath)
            .then(() => openResolvedFile(docPath, resolved.line))
            .catch(() => openResolvedFile(resolved.path, resolved.line))
          return
        }
        openResolvedFile(resolved.path, resolved.line)
      },
    }),
    [baseEnv, cwd, device, navigateAppRoute, onOpenPath, path, refreshNonce, threadEnv, tunnelManager]
  )

  const ImageRenderer = useMemo(() => {
    function BoundDeviceImage({ src, alt, className }: React.ComponentProps<"img">) {
      return (
        <DeviceRelativeImage
          src={typeof src === "string" ? src : undefined}
          alt={alt}
          basePath={path}
          tunnelManager={tunnelManager}
          device={device}
          refreshNonce={refreshNonce}
          className={className}
        />
      )
    }
    return BoundDeviceImage
  }, [device, path, refreshNonce, tunnelManager])

  return (
    <div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] rounded-2xl bg-background px-5 py-4 text-sm">
      <ThreadEnvContext.Provider value={markdownEnv}>
        <Markdown imageComponent={ImageRenderer}>{content}</Markdown>
      </ThreadEnvContext.Provider>
    </div>
  )
})
