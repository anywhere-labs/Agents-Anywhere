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
import { CheckIcon, CircleAlertIcon, LoaderCircleIcon, LockIcon, LockOpenIcon, UsersIcon, WaypointsIcon, WifiIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { MessageKey } from "@/lib/i18n"
import type { DeviceMergeState } from "@/lib/mesh/session-merge"
import { useWorkbench, type EncryptedMeshState } from "@/lib/state/workbench-context"
import {
  isCloudRelayedLanDevice,
  isLanDevice,
  isSharedDevice,
  type ClientDeviceTrustRecord,
  type DeviceRecord,
  type SessionSummary,
} from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceInfoCache } from "@/lib/workbench/device-info"

export type DeviceState = "offline" | "online" | "locked" | "unlocked" | "problem"

export interface DeviceColorSwatch {
  id: string
  dotClass: string
  textClass: string
  labelKey: MessageKey
}

/** Number of primary palette slots used for deterministic hash fallback when a device has no custom color set. */
export const DEFAULT_DEVICE_COLOR_COUNT = 8

/** Anywhere UI validated semantic categorical palette (16 chromatic options across 2 rows of 8; neutral grey is reserved for offline). */
export const DEVICE_COLOR_PALETTE: readonly DeviceColorSwatch[] = [
  { id: "emerald", dotClass: "bg-series-3", textClass: "text-series-3", labelKey: "device.color.emerald" },
  { id: "blue", dotClass: "bg-series-1", textClass: "text-series-1", labelKey: "device.color.blue" },
  { id: "violet", dotClass: "bg-series-7", textClass: "text-series-7", labelKey: "device.color.violet" },
  { id: "amber", dotClass: "bg-series-4", textClass: "text-series-4", labelKey: "device.color.amber" },
  { id: "rose", dotClass: "bg-series-5", textClass: "text-series-5", labelKey: "device.color.rose" },
  { id: "orange", dotClass: "bg-series-2", textClass: "text-series-2", labelKey: "device.color.orange" },
  { id: "green", dotClass: "bg-series-6", textClass: "text-series-6", labelKey: "device.color.green" },
  { id: "crimson", dotClass: "bg-series-8", textClass: "text-series-8", labelKey: "device.color.crimson" },
  { id: "teal", dotClass: "bg-device-teal", textClass: "text-device-teal", labelKey: "device.color.teal" },
  { id: "cyan", dotClass: "bg-device-cyan", textClass: "text-device-cyan", labelKey: "device.color.cyan" },
  { id: "sky", dotClass: "bg-device-sky", textClass: "text-device-sky", labelKey: "device.color.sky" },
  { id: "indigo", dotClass: "bg-device-indigo", textClass: "text-device-indigo", labelKey: "device.color.indigo" },
  { id: "purple", dotClass: "bg-device-purple", textClass: "text-device-purple", labelKey: "device.color.purple" },
  { id: "fuchsia", dotClass: "bg-device-fuchsia", textClass: "text-device-fuchsia", labelKey: "device.color.fuchsia" },
  { id: "lime", dotClass: "bg-device-lime", textClass: "text-device-lime", labelKey: "device.color.lime" },
  { id: "yellow", dotClass: "bg-device-yellow", textClass: "text-device-yellow", labelKey: "device.color.yellow" },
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
  return DEVICE_COLOR_PALETTE[hash % DEFAULT_DEVICE_COLOR_COUNT]!
}

/** Accessible radio-group swatch picker with keyboard arrow support, checkmark cue, and semantic color tokens. */
export function DeviceColorSwatchGroup({
  value,
  onChange,
  ariaLabel,
  disabled = false,
  size = "default",
  className,
}: {
  value: string
  onChange: (colorId: string) => void
  ariaLabel: string
  disabled?: boolean
  size?: "compact" | "default" | "lg"
  className?: string
}) {
  const { t } = useI18n()
  const activeIdx = Math.max(0, DEVICE_COLOR_PALETTE.findIndex((c) => c.id === value))

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return
    let nextIdx: number | null = null
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIdx = (index + 1) % DEVICE_COLOR_PALETTE.length
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIdx = (index - 1 + DEVICE_COLOR_PALETTE.length) % DEVICE_COLOR_PALETTE.length
    }
    if (nextIdx === null) return
    event.preventDefault()
    const nextSwatch = DEVICE_COLOR_PALETTE[nextIdx]
    if (!nextSwatch) return
    onChange(nextSwatch.id)
    const group = event.currentTarget.closest('[role="radiogroup"]')
    const buttons = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    buttons?.[nextIdx]?.focus()
  }

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn(
        size === "compact"
          ? "grid w-fit grid-cols-8 justify-items-center gap-1.5"
          : "grid w-full max-w-[23rem] grid-cols-8 justify-items-center gap-x-1 gap-y-2 sm:gap-x-1.5",
        className
      )}
    >
      {DEVICE_COLOR_PALETTE.map((swatch, index) => {
        const selected = swatch.id === value
        const label = t(swatch.labelKey)
        return (
          <button
            key={swatch.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={label}
            title={label}
            disabled={disabled}
            tabIndex={index === activeIdx ? 0 : -1}
            onClick={() => onChange(swatch.id)}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={cn(
              "group/swatch relative flex items-center justify-center rounded-full transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50",
              size === "lg" ? "size-9" : size === "compact" ? "size-7 pointer-coarse:size-10" : "size-8 sm:size-7",
              !selected && "hover:scale-110",
              selected && "ring-2 ring-foreground/75 ring-offset-2 ring-offset-card"
            )}
          >
            <span
              className={cn(
                "flex items-center justify-center rounded-full transition-transform",
                size === "lg" ? "size-6 sm:size-7" : size === "compact" ? "size-4.5" : "size-5.5 sm:size-5",
                swatch.dotClass
              )}
            >
              {selected && (
                <CheckIcon
                  className={cn("text-background drop-shadow-xs", size === "lg" ? "size-3.5" : "size-3")}
                  strokeWidth={2.8}
                  aria-hidden="true"
                />
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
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

export interface ResolvedDeviceError {
  code: string
  message: string
}

/**
 * Unify all live per-device error signals (status RPC cache, remote E2EE mesh state, and session fan-out merge state)
 * while ignoring expected unpaired-device markers (`e2e_not_paired` / `encrypted`).
 */
export function resolveDeviceError({
  infoError,
  encryptedMeshState,
  mergeSlice,
}: {
  infoError?: { code: string; message: string } | null
  encryptedMeshState?: EncryptedMeshState | null
  mergeSlice?: Pick<DeviceMergeState, "status" | "error_code" | "error_message"> | null
}): ResolvedDeviceError | null {
  if (infoError && infoError.code !== "e2e_not_paired") {
    return infoError
  }
  if (encryptedMeshState?.status === "error") {
    return {
      code: "mesh_error",
      message: encryptedMeshState.error || "Encrypted mesh connection failed",
    }
  }
  if (mergeSlice && (mergeSlice.status === "error" || mergeSlice.status === "timeout")) {
    const code = mergeSlice.error_code ?? (mergeSlice.status === "timeout" ? "timeout" : "device_error")
    if (code !== "e2e_not_paired") {
      return {
        code,
        message: mergeSlice.error_message || (mergeSlice.status === "timeout" ? "Request timed out" : "Device request failed"),
      }
    }
  }
  return null
}

/** The device's state, with the last status/mesh/session read's error (nothing is fetched here). */
export function useDeviceState(
  device: Pick<
    DeviceRecord,
    | "id"
    | "presence"
    | "mode_hint"
    | "is_local"
    | "is_lan"
    | "lan_via_cloud"
    | "lan_relay_host_name"
    | "color"
    | "ownership"
    | "owner_display_name"
  >
): {
  state: DeviceState
  label: string
  color: DeviceColorSwatch
  shared: boolean
  lan: boolean
  cloudRelayed: boolean
} {
  const { t } = useI18n()
  const { tunnelManager, deviceTrusts, encryptedMeshStates, mergeState, isLocalDevice, preferences } = useWorkbench()
  const cachedInfo = useSyncExternalStore(
    deviceInfoCache.subscribe,
    () => deviceInfoCache.get(tunnelManager, device.id),
    () => null
  )
  const error = resolveDeviceError({
    infoError: cachedInfo?.error ?? null,
    encryptedMeshState: encryptedMeshStates[device.id] ?? null,
    mergeSlice: mergeState.byDevice[device.id] ?? null,
  })
  const shared = isSharedDevice(device)
  const lan = isLanDevice(device)
  const cloudRelayed = isCloudRelayedLanDevice(device)
  const local = Boolean(device.is_local || isLocalDevice(device.id))
  const paired = Boolean(deviceTrusts[device.id]) || lan || (local && device.mode_hint === "encrypted")
  const state = deviceState(device, { paired, error })
  // Collaborators personalize shared device colors locally without mutating the owner's device color.
  const persistedColor = shared
    ? (preferences.deviceColors?.[device.id] ?? device.color)
    : (device.color ?? cachedInfo?.settings?.device_color ?? preferences.deviceColors?.[device.id])
  const color = resolveDeviceColor(device.id, persistedColor)
  const baseLabel =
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
  const owner = device.owner_display_name?.trim()
  const lanPrefix = device.lan_relay_host_name
    ? t(cloudRelayed ? "lan.badgeCloudRelayed" : "lan.badgeRelayed", { host: device.lan_relay_host_name })
    : t("lan.badgeDirect")
  const label = lan
    ? `${lanPrefix} · ${state === "offline" ? t("devices.offline") : t("devices.online")}`
    : shared
      ? owner
        ? `${t("devices.sharedBy", { owner })} · ${baseLabel}`
        : `${t("devices.sharedBadge")} · ${baseLabel}`
      : baseLabel
  return { state, label, color, shared, lan, cloudRelayed }
}

export function DeviceStatusIcon({
  device,
  className,
}: {
  device: Pick<
    DeviceRecord,
    | "id"
    | "presence"
    | "mode_hint"
    | "is_local"
    | "is_lan"
    | "lan_via_cloud"
    | "lan_relay_host_name"
    | "color"
    | "ownership"
    | "owner_display_name"
  >
  className?: string
}) {
  const { state, label, color, shared, lan, cloudRelayed } = useDeviceState(device)
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-state={state}
      data-shared={shared ? "true" : undefined}
      data-lan={lan ? "true" : undefined}
      data-lan-via-cloud={cloudRelayed ? "true" : undefined}
      className={cn("relative flex size-4 shrink-0 items-center justify-center", className)}
    >
      {cloudRelayed ? (
        <WaypointsIcon
          className={cn(
            "size-3.5!",
            state === "offline"
              ? "text-muted-foreground/45"
              : state === "problem"
                ? "text-warning"
                : color.textClass
          )}
          strokeWidth={2.2}
        />
      ) : lan ? (
        <WifiIcon
          className={cn(
            "size-3.5!",
            state === "offline"
              ? "text-muted-foreground/45"
              : state === "problem"
                ? "text-warning"
                : color.textClass
          )}
          strokeWidth={2.2}
        />
      ) : shared ? (
        <>
          <UsersIcon className={cn("size-3.5!", state === "offline" ? "text-muted-foreground" : "text-foreground")} />
          <span
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
              state === "online" || state === "unlocked"
                ? color.dotClass
                : state === "problem"
                  ? "bg-warning"
                  : state === "locked"
                    ? "bg-muted-foreground/75"
                    : "bg-muted-foreground/40"
            )}
          />
        </>
      ) : state === "locked" ? (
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

/** Trailing error indicator rendered directly after a device's name whenever the device is in `problem` state. */
export function DeviceProblemIcon({
  device,
  withTooltip = true,
  className,
}: {
  device: Pick<DeviceRecord, "id" | "presence" | "mode_hint" | "is_local" | "color" | "ownership" | "owner_display_name">
  withTooltip?: boolean
  className?: string
}) {
  const { state, label } = useDeviceState(device)
  if (state !== "problem") return null
  if (!withTooltip) {
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        data-device-error-icon=""
        className={cn("inline-flex shrink-0 items-center justify-center text-destructive", className)}
      >
        <CircleAlertIcon className="size-3.5!" aria-hidden="true" />
      </span>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={label}
            data-device-error-icon=""
            className={cn("inline-flex shrink-0 items-center justify-center text-destructive", className)}
          />
        }
      >
        <CircleAlertIcon className="size-3.5!" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-64 break-words">
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * "This device" tag after a device's name, shown only for the machine whose Connector this Desktop app runs.
 * Browsers and the mobile embed never have a local Connector, so it never renders there.
 */
export function LocalDeviceBadge({
  device,
  className,
}: {
  device: Pick<DeviceRecord, "id" | "is_local">
  className?: string
}) {
  const { t } = useI18n()
  const { isLocalDevice } = useWorkbench()
  if (!device.is_local && !isLocalDevice(device.id)) return null
  return (
    <Badge
      variant="outline"
      data-local-device-badge=""
      className={cn("h-5 shrink-0 px-1.5 font-normal text-muted-foreground", className)}
    >
      {t("devices.localBadge")}
    </Badge>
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
