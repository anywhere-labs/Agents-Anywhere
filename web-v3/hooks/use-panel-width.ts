"use client"

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"

/**
 * A side panel's width: dragged by its edge, persisted per `spec.key` in localStorage (and optionally synced with a
 * server/session layout via `fallbackWidth` + `onCommit` / `onReset`).
 * `max` is read when the width is clamped; callers that know the room actually left pass a smaller cap at render.
 */
export interface PanelWidthSpec {
  /** localStorage key (may be dynamic, e.g. per session) */
  key: string
  initial: number
  min: number
  /** The widest it may be for the current window. */
  max: () => number
}

export interface UsePanelWidthOptions {
  /** Authoritative fallback width (e.g. saved with a session on the device) when no local entry is stored yet. */
  fallbackWidth?: number | null
  onCommit?: (width: number) => void
  onReset?: () => void
}

export function clampWidth(spec: PanelWidthSpec, width: number, cap = Infinity) {
  const max = Math.max(spec.min, Math.min(spec.max(), cap))
  return Math.round(Math.min(max, Math.max(spec.min, width)))
}

const listeners = new Set<() => void>()

function emitChange() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  const onStorage = () => listener()
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage)
  }
  return () => {
    listeners.delete(listener)
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage)
    }
  }
}

export function readStoredPanelWidth(key: string): number | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null || raw === "") return null
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

export function writeStoredPanelWidth(key: string, width: number | null) {
  if (typeof window === "undefined") return
  try {
    if (width === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, String(width))
  } catch {
    // Private mode or storage quota: fall back to in-memory state.
  }
  emitChange()
}

export function resolvePanelWidth(
  spec: PanelWidthSpec,
  storedRaw: number | null,
  fallbackWidth?: number | null
): number {
  if (storedRaw !== null && Number.isFinite(storedRaw) && storedRaw > 0) {
    return clampWidth(spec, storedRaw)
  }
  if (typeof fallbackWidth === "number" && Number.isFinite(fallbackWidth) && fallbackWidth > 0) {
    return clampWidth(spec, fallbackWidth)
  }
  return spec.initial
}

export function usePanelWidth(spec: PanelWidthSpec, options?: UsePanelWidthOptions) {
  const specRef = useRef(spec)
  const optionsRef = useRef(options)
  useEffect(() => {
    specRef.current = spec
    optionsRef.current = options
  }, [spec, options])

  const storedRaw = useSyncExternalStore(
    subscribe,
    () => readStoredPanelWidth(spec.key),
    () => null
  )

  // Drag preview is scoped to `spec.key` so switching sessions discards any stale drag immediately.
  const [drag, setDrag] = useState<{ key: string; width: number } | null>(null)
  const width =
    drag?.key === spec.key
      ? drag.width
      : resolvePanelWidth(spec, storedRaw, options?.fallbackWidth)

  /** While dragging: follow the pointer without writing to storage on every frame. */
  const preview = useCallback((w: number) => {
    const current = specRef.current
    setDrag({ key: current.key, width: clampWidth(current, w) })
  }, [])

  const commit = useCallback((w: number) => {
    const current = specRef.current
    const next = clampWidth(current, w)
    setDrag(null)
    writeStoredPanelWidth(current.key, next)
    optionsRef.current?.onCommit?.(next)
  }, [])

  const reset = useCallback(() => {
    const current = specRef.current
    setDrag(null)
    writeStoredPanelWidth(current.key, null)
    optionsRef.current?.onReset?.()
  }, [])

  return { width, preview, commit, reset }
}
