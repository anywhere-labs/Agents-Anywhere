// Shared device-name hygiene for onboarding, settings, and local Desktop device synthesis.
// Mirrors `connector-v3/src/common/device-name.ts` so UI placeholders ("This Computer" / "这台电脑")
// are never pre-filled as default editable device names or persisted as real machine names.

const PLACEHOLDER_DEVICE_NAMES = new Set(["this computer", "这台电脑", "此电脑"])

/** True when a device name is blank or still a generic placeholder rather than a real device name. */
export function isPlaceholderDeviceName(name: string | null | undefined): boolean {
  const trimmed = name?.trim()
  if (!trimmed) return true
  return PLACEHOLDER_DEVICE_NAMES.has(trimmed.toLowerCase())
}

/** Strip trailing mDNS `.local` suffix from OS hostnames (e.g. `MacBook-Pro.local` -> `MacBook-Pro`). */
export function stripLocalHostnameSuffix(hostname: string | null | undefined): string {
  const trimmed = hostname?.trim() ?? ""
  if (!trimmed) return ""
  return trimmed.replace(/\.local$/iu, "").trim() || trimmed
}

/**
 * Resolve the best initial default name to prefill in the device naming input:
 * 1. Explicitly persisted device name (`Device/get_settings.device_name`), if not a placeholder
 * 2. Effective OS computer name reported by `Device/info.device_name` (macOS ComputerName / hostname)
 * 3. Cleaned OS hostname (`Device/info.hostname` without `.local`)
 * 4. Existing device list name, ONLY if not a placeholder like `"This Computer"`
 * 5. `""` (leave blank rather than pre-filling `"This Computer"`)
 */
export function resolveSuggestedDeviceName(input: {
  persistedName?: string | null
  statusDeviceName?: string | null
  hostname?: string | null
  fallbackDeviceName?: string | null
}): string {
  const candidates = [
    input.persistedName,
    input.statusDeviceName,
    stripLocalHostnameSuffix(input.hostname),
    input.fallbackDeviceName,
  ]
  for (const candidate of candidates) {
    if (!isPlaceholderDeviceName(candidate)) {
      return candidate!.trim()
    }
  }
  return ""
}
