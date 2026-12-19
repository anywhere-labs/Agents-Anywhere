import { execFileSync } from "node:child_process";
import os from "node:os";

const PLACEHOLDER_DEVICE_NAMES = new Set(["this computer", "这台电脑", "此电脑"]);

/** True when a device name is missing or still a UI placeholder ("This Computer" / "这台电脑"). */
export function isPlaceholderDeviceName(name: string | null | undefined): boolean {
  const trimmed = name?.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_DEVICE_NAMES.has(trimmed.toLowerCase());
}

let cachedSystemDeviceName: string | null = null;

function readMacComputerNameSync(): string | null {
  try {
    const output = execFileSync("scutil", ["--get", "ComputerName"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output || null;
  } catch {
    return null;
  }
}

/**
 * Resolve a human-readable OS device name:
 * - macOS: `scutil --get ComputerName`, falling back to `os.hostname()` without trailing `.local`.
 * - Other platforms: `os.hostname()` without trailing `.local`.
 */
export function resolveSystemDeviceName(options?: {
  platform?: NodeJS.Platform;
  hostname?: string;
  readMacComputerName?: () => string | null;
}): string {
  const useCache = !options;
  if (useCache && cachedSystemDeviceName) return cachedSystemDeviceName;

  const platform = options?.platform ?? process.platform;
  let resolved: string | null = null;

  if (platform === "darwin") {
    const macName = options?.readMacComputerName ? options.readMacComputerName() : readMacComputerNameSync();
    if (macName && macName.trim().length > 0) {
      resolved = macName.trim();
    }
  }

  if (!resolved) {
    const rawHost = (options?.hostname ?? os.hostname()).trim();
    const stripped = rawHost.replace(/\.local$/i, "").trim();
    resolved = stripped || rawHost || "device";
  }

  if (useCache) cachedSystemDeviceName = resolved;
  return resolved;
}

/**
 * Resolve the device name to sync to the remote control plane when going online:
 * 1. User's locally configured device name (unless empty or a default placeholder like "This Computer")
 * 2. Explicit host/CLI `--device-name` option (unless empty or a default placeholder)
 * 3. Existing cloud binding device name (unless empty or a default placeholder)
 * 4. OS device name (`resolveSystemDeviceName()`)
 */
export function resolveOnlineDeviceName(input: {
  localDeviceName?: string | null;
  optionDeviceName?: string | null;
  bindingDeviceName?: string | null;
  systemDeviceName?: string;
}): string {
  if (!isPlaceholderDeviceName(input.localDeviceName)) {
    return input.localDeviceName!.trim();
  }
  if (!isPlaceholderDeviceName(input.optionDeviceName)) {
    return input.optionDeviceName!.trim();
  }
  if (!isPlaceholderDeviceName(input.bindingDeviceName)) {
    return input.bindingDeviceName!.trim();
  }
  const fallback = input.systemDeviceName?.trim();
  return fallback || resolveSystemDeviceName();
}
