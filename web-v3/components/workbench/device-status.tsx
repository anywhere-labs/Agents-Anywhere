"use client"

// A device's state as one mark, in the place of the device's own icon:
//   semantic color dot online (customizable per device, deterministic fallback when unset)
//   closed lock        online, encrypted, not paired with this client yet (locked)
//   open lock          online, encrypted and paired
//   grey dot           offline
//   yellow dot         a problem: its status could not be read, or this client pinned it for end-to-end encryption
//                      and it now reports normal mode (it will not be talked to in plaintext)
// Sized like a 16px icon so it lines up with the other rows' icons.
import { useSyncExternalStore } from "react"
import { CircleAlertIcon, LoaderCircleIcon, LockIcon, LockOpenIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { ClientDeviceTrustRecord, DeviceRecord, SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceInfoCache } from "@/lib/workbench/device-info"

export type DeviceState = "offline" | "online" | "locked" | "unlocked" | "problem"

export interface DeviceColorSwatch {
  id: string
  dotClass: string
}

/** Anywhere UI validated semantic categorical palette (colored dot when online; neutral grey when offline). */
export const DEVICE_COLOR_PALETTE: readonly DeviceColorSwatch[] = [
  { id: "emerald", dotClass: "bg-series-3" },
  { id: "blue", dotClass: "bg-series-1" },
  { id: "violet", dotClass: "bg-series-7" },
  { id: "amber", dotClass: "bg-series-4" },
  { id: "rose", dotClass: "bg-series-5" },
  { id: "orange", dotClass: "bg-series-2" },
  { id: "green", dotClass: "bg-series-6" },
  { id: "crimson", dotClass: "bg-series-8" },
]

export function resolveDeviceColor(deviceId: string, customColorId?: string | null): DeviceColorSwatch {
  if (customColorId) {
    const matched = DEVICE_COLOR_PALETTE.find((c) => c.id === customColorId)
    if (matched) return matched
  }
  let hash = 0
  for (let i = 0; i < deviceId.length; i++) {
    hash = (hash * 31 + deviceId.charCodeAt(i)) >>> 0
  }
  return DEVICE_COLOR_PALETTE[hash % DEVICE_COLOR_PALETTE.length]!
}

/**
 * Single source of truth for whether a device requires E2EE protection (either currently reporting
 * `mode_hint === "encrypted"` OR pinned locally for E2EE in the client vault, preventing downgrade).
 */
export function isDeviceEncrypted(
  device: Pick<DeviceRecord, "mode_hint">,
  trust?: ClientDeviceTrustRecord | null
): boolean {
  return device.mode_hint === "encrypted" || Boolean(trust)
}

export function deviceState(
  device: Pick<DeviceRecord, "presence" | "mode_hint">,
  { paired, error }: { paired: boolean; error: { code: string } | null }
): DeviceState {
  if (device.presence !== "online") return "offline"
  if (paired && device.mode_hint !== "encrypted") return "problem"
  if (error && error.code !== "e2e_not_paired") return "problem"
  if (device.mode_hint === "encrypted") return paired ? "unlocked" : "locked"
  return "online"
}

/** The device's state, with the last status read's error (from the shared device cache; nothing is fetched here). */
export function useDeviceState(device: Pick<DeviceRecord, "id" | "presence" | "mode_hint" | "is_local">): {
  state: DeviceState
  label: string
  color: DeviceColorSwatch
} {
  const { t } = useI18n()
  const { tunnelManager, deviceTrusts, isLocalDevice, preferences } = useWorkbench()
  const error = useSyncExternalStore(
    deviceInfoCache.subscribe,
    () => deviceInfoCache.get(tunnelManager, device.id).error,
    () => null
  )
  const local = Boolean(device.is_local || isLocalDevice(device.id))
  const paired = Boolean(deviceTrusts[device.id]) || (local && device.mode_hint === "encrypted")
  const state = deviceState(device, { paired, error })
  const color = resolveDeviceColor(device.id, preferences.deviceColors?.[device.id])
  const label =
    state === "offline"
      ? t("devices.offline")
      : state === "online"
        ? t("devices.online")
        : state === "locked"
          ? t("devices.stateLocked")
          : state === "unlocked"
            ? t("devices.stateUnlocked")
            : error && error.code !== "e2e_not_paired"
              ? `${t("devices.stateProblem")}: ${error.message}`
              : t("devices.stateProblemPinned")
  return { state, label, color }
}

export function DeviceStatusIcon({
  device,
  className,
}: {
  device: Pick<DeviceRecord, "id" | "presence" | "mode_hint" | "is_local">
  className?: string
}) {
  const { state, label, color } = useDeviceState(device)
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-state={state}
      className={cn("relative flex size-4 shrink-0 items-center justify-center", className)}
    >
      {state === "locked" ? (
        <LockIcon className="size-3.5! text-foreground" />
      ) : state === "unlocked" ? (
        <>
          <LockOpenIcon className="size-3.5! text-foreground" />
          <span className={cn("absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar", color.dotClass)} />
        </>
      ) : (
        <span
          className={cn(
            "size-2 rounded-full",
            state === "online" ? color.dotClass : state === "problem" ? "bg-warning" : "bg-muted-foreground/40"
          )}
        />
      )}
    </span>
  )
}

/**
 * Single consistent status indicator for a conversation across Sidebar, Device page, and Orches panel:
 * - running: spinner (never a solid green dot that conflicts with "idle/online")
 * - waiting: amber warning dot
 * - error: destructive alert icon / dot
 * - offline: muted dot
 * - idle: optional subtle muted dot (or null when omitted)
 */
export function SessionStatusIndicator({
  state,
  offline = false,
  showIdle = false,
  className,
}: {
  state?: SessionSummary["state"]
  offline?: boolean
  showIdle?: boolean
  className?: string
}) {
  if (offline) {
    return <span className={cn("size-1.5 shrink-0 rounded-full bg-muted-foreground/40", className)} />
  }
  if (state === "running") {
    return <LoaderCircleIcon className={cn("size-3.5 shrink-0 animate-spin text-muted-foreground", className)} />
  }
  if (state === "waiting") {
    return <span className={cn("size-2 shrink-0 rounded-full bg-warning", className)} />
  }
  if (state === "error") {
    return <CircleAlertIcon className={cn("size-3.5 shrink-0 text-destructive", className)} />
  }
  if (showIdle) {
    return <span className={cn("size-1.5 shrink-0 rounded-full bg-muted-foreground/60", className)} />
  }
  return null
}
