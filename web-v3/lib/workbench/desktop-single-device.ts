import type { DesktopStateSnapshot } from "@/lib/platform/desktop"
import { isSharedDevice, type DeviceRecord } from "@/lib/types/v3"

/**
 * On Desktop when the workspace has strictly one device (and the device list has settled),
 * the sidebar hides the redundant "Devices" group and the New Conversation screen elevates
 * that single device to its top-left header while hiding the inline device picker chip.
 */
export function getDesktopSingleDevice({
  desktopMode,
  devicesLoaded,
  devices,
}: {
  desktopMode: boolean
  devicesLoaded: boolean
  devices: readonly DeviceRecord[]
}): DeviceRecord | null {
  if (!desktopMode || !devicesLoaded || devices.length !== 1) return null
  const only = devices[0]
  if (!only || isSharedDevice(only)) return null
  return only
}

/**
 * Resolves the Desktop app's local device ID for the sidebar footer's "Open device settings" shortcut.
 * Works regardless of how many cloud devices are attached to the account.
 */
export function resolveDesktopLocalDeviceId({
  desktopState,
  devices,
  isLocalDevice,
}: {
  desktopState?: DesktopStateSnapshot | null
  devices: readonly DeviceRecord[]
  isLocalDevice?: (deviceId: string) => boolean
}): string | null {
  return (
    desktopState?.status?.device_id ??
    desktopState?.localConnection?.deviceId ??
    devices.find((d) => Boolean(d.is_local || isLocalDevice?.(d.id)))?.id ??
    devices.find((d) => !isSharedDevice(d))?.id ??
    devices[0]?.id ??
    null
  )
}
