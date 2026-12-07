/**
 * Shared local port-scan range helpers persisted across the Side Browser launcher and Port Forwarding page.
 */

export interface PortRange {
  min: number
  max: number
}

export const DEFAULT_PORT_RANGE: PortRange = { min: 3000, max: 9999 }

export const PORT_RANGE_PRESETS: readonly { id: "dev" | "user"; min: number; max: number }[] = [
  { id: "dev", min: 3000, max: 9999 },
  { id: "user", min: 1024, max: 49151 },
]

const STORAGE_KEY = "aa-v3:listening-port-range"

export function validatePortRange(minRaw: number, maxRaw: number): PortRange | null {
  if (!Number.isInteger(minRaw) || !Number.isInteger(maxRaw)) return null
  if (minRaw < 1 || maxRaw > 65535 || minRaw > maxRaw) return null
  return { min: minRaw, max: maxRaw }
}

export function readSavedPortRange(): PortRange {
  if (typeof window === "undefined") return DEFAULT_PORT_RANGE
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_PORT_RANGE
    const parsed = JSON.parse(raw) as { min?: unknown; max?: unknown }
    if (typeof parsed.min === "number" && typeof parsed.max === "number") {
      return validatePortRange(parsed.min, parsed.max) ?? DEFAULT_PORT_RANGE
    }
  } catch {
    // ignore corrupted storage
  }
  return DEFAULT_PORT_RANGE
}

export function writeSavedPortRange(range: PortRange): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(range))
  } catch {
    // ignore storage quota errors
  }
}
