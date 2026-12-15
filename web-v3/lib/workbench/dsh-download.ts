import { getDesktopBridge } from "@/lib/platform/desktop"

export const DSH_DOWNLOAD_MAC_URL = "https://www.dshdesktop.cn/api/downloads/mac"
export const DSH_DOWNLOAD_WINDOWS_URL = "https://www.dshdesktop.cn/api/downloads/windows"
export const DSH_WEBSITE_URL = "https://dshdesktop.cn"
export const DSH_VERSION_API_URL = "https://www.dshdesktop.cn/api/desktop/version"

export type DshClientPlatform = "macos" | "windows" | "linux" | "unknown"

export function detectDshPlatform(osHint?: string | null): DshClientPlatform {
  const hint = osHint?.trim().toLowerCase() ?? ""
  if (hint.includes("darwin") || hint.includes("mac")) return "macos"
  if (hint.includes("win")) return "windows"
  if (hint.includes("linux")) return "linux"
  if (typeof navigator !== "undefined") {
    const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase()
    if (ua.includes("mac")) return "macos"
    if (ua.includes("win")) return "windows"
    if (ua.includes("linux")) return "linux"
  }
  return "unknown"
}

/** Official direct download URL for DeepSeek Harness Desktop (falls back to dshdesktop.cn on Linux/unknown). */
export function resolveDshDownloadUrl(osHint?: string | null): string {
  const plat = detectDshPlatform(osHint)
  if (plat === "macos") return DSH_DOWNLOAD_MAC_URL
  if (plat === "windows") return DSH_DOWNLOAD_WINDOWS_URL
  return DSH_WEBSITE_URL
}

/** Opens an external URL via Electron's shell bridge on Desktop, or in a new tab on Web. */
export async function openExternalUrl(url: string): Promise<void> {
  const bridge = getDesktopBridge()
  if (bridge) {
    await bridge.openExternal(url)
    return
  }
  window.open(url, "_blank", "noopener,noreferrer")
}
