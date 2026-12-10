/**
 * Desktop-only local file & folder OS actions (`Open with default app`, `Open with ▸`,
 * `Reveal in Finder / File Explorer`, and `Open folder in Finder / File Explorer`).
 *
 * Strictly gated to the local Desktop device so remote devices and plain Web browsers never
 * expose OS shell actions against paths that do not live on the user's current machine.
 */

import type * as React from "react"
import { toast } from "sonner"

import type { MessageKey, Vars } from "@/lib/i18n"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  captureContextMenuPosition,
  dispatchContextMenuAt,
  openContextMenu,
  openDesktopContextMenu,
  type ContextMenuEntryInput,
} from "@/lib/platform/context-menu"
import {
  desktopPlatform,
  hasDesktopLocalFileActions,
  listDesktopOpenWithApps,
  openDesktopPath,
  openDesktopPathWith,
  showDesktopPathInFolder,
  type DesktopFileActionResult,
  type DesktopOpenWithApp,
} from "@/lib/platform/desktop"
import { devicePathBaseName, isAbsoluteDevicePath } from "@/lib/workbench/tree"

export type TranslateFn = (key: MessageKey, vars?: Vars) => string
export type LocalPathKind = "file" | "folder"

const APPS_CACHE_TTL_MS = 30_000
const APPS_CACHE_MAX = 64

interface CachedApps {
  expiresAt: number
  apps: DesktopOpenWithApp[]
}

const rendererAppsCache = new Map<string, CachedApps>()

export function clearLocalOpenWithCache(): void {
  rendererAppsCache.clear()
}

function cacheKeyFor(filePath: string, kind: LocalPathKind): string {
  if (kind === "folder") return "__folder__"
  const base = devicePathBaseName(filePath)
  const dot = base.lastIndexOf(".")
  if (dot > 0 && dot < base.length - 1) {
    return `ext:${base.slice(dot).toLowerCase()}`
  }
  return `file:${base.toLowerCase()}`
}

/** True when `filePath` is a real absolute OS path suitable for Desktop shell operations. */
export function isUsableLocalPath(filePath: string | null | undefined): filePath is string {
  if (!filePath || typeof filePath !== "string") return false
  const trimmed = filePath.trim()
  if (!trimmed || !isAbsoluteDevicePath(trimmed)) return false
  // Windows virtual drives root ("/") is synthetic and not a real filesystem folder.
  if (desktopPlatform() === "win32" && trimmed === "/") return false
  return true
}

/**
 * True ONLY when running inside Desktop Electron with local file IPCs AND targeting this
 * machine's own local Connector device.
 */
export function isDesktopLocalTarget(opts: {
  device?: { id: string; is_local?: boolean } | null
  deviceId?: string | null
  tunnelManager?: Pick<DeviceTunnelManager, "isLocalDevice"> | null
  isLocalDevice?: ((deviceId: string) => boolean) | null
  explicitIsLocal?: boolean
}): boolean {
  if (!hasDesktopLocalFileActions()) return false
  if (opts.explicitIsLocal === true) return true
  if (opts.device?.is_local === true) return true
  const id = opts.device?.id ?? opts.deviceId ?? null
  if (!id) return false
  if (opts.tunnelManager?.isLocalDevice(id)) return true
  if (opts.isLocalDevice?.(id)) return true
  return false
}

export function fileManagerOpenLabel(t: TranslateFn, platform: string | null = desktopPlatform()): string {
  if (platform === "darwin") return t("localFile.openInFinder")
  if (platform === "win32") return t("localFile.openInExplorer")
  return t("localFile.openInFileManager")
}

export function fileManagerRevealLabel(t: TranslateFn, platform: string | null = desktopPlatform()): string {
  if (platform === "darwin") return t("localFile.revealInFinder")
  if (platform === "win32") return t("localFile.revealInExplorer")
  return t("localFile.revealInFileManager")
}

function formatActionError(res: DesktopFileActionResult, t: TranslateFn): string {
  if (res.error === "path_not_found") return t("localFile.pathNotFound")
  if (res.error === "app_not_found") return t("localFile.appNotFound")
  return t("localFile.openFailed", { error: res.error || "unknown" })
}

function reportActionFailure(res: DesktopFileActionResult, t: TranslateFn): void {
  if (res.ok || res.canceled) return
  toast.error(formatActionError(res, t))
}

export async function runOpenLocalPath(filePath: string, t: TranslateFn): Promise<boolean> {
  if (!isUsableLocalPath(filePath)) return false
  const res = await openDesktopPath(filePath)
  reportActionFailure(res, t)
  return res.ok
}

export async function runShowLocalInFolder(filePath: string, t: TranslateFn): Promise<boolean> {
  if (!isUsableLocalPath(filePath)) return false
  const res = await showDesktopPathInFolder(filePath)
  reportActionFailure(res, t)
  return res.ok
}

export async function runOpenLocalWith(
  filePath: string,
  appPath: string | null | undefined,
  t: TranslateFn,
): Promise<boolean> {
  if (!isUsableLocalPath(filePath)) return false
  const res = await openDesktopPathWith(filePath, appPath ?? null)
  reportActionFailure(res, t)
  return res.ok
}

/** Filter apps for display (for folders on macOS, omit Finder since "Open in Finder" is a dedicated item). */
export function filterDisplayApps(
  apps: readonly DesktopOpenWithApp[],
  kind: LocalPathKind,
): DesktopOpenWithApp[] {
  if (kind !== "folder") return [...apps]
  return apps.filter((app) => app.path !== "/System/Library/CoreServices/Finder.app")
}

/**
 * Fetch compatible OS applications for a local file/folder with short renderer-side extension caching
 * and a strict timeout so right-click menus always stay responsive.
 */
export async function fetchLocalOpenWithApps(
  filePath: string,
  kind: LocalPathKind,
  timeoutMs = 350,
): Promise<DesktopOpenWithApp[]> {
  if (!hasDesktopLocalFileActions() || !isUsableLocalPath(filePath)) return []
  const key = cacheKeyFor(filePath, kind)
  const now = Date.now()
  const hit = rendererAppsCache.get(key)
  if (hit && hit.expiresAt > now) {
    return hit.apps
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const apps = await Promise.race<DesktopOpenWithApp[]>([
      listDesktopOpenWithApps(filePath),
      new Promise<DesktopOpenWithApp[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs)
      }),
    ])
    if (apps.length > 0) {
      if (rendererAppsCache.size >= APPS_CACHE_MAX) {
        const oldest = rendererAppsCache.keys().next().value
        if (oldest !== undefined) rendererAppsCache.delete(oldest)
      }
      rendererAppsCache.set(key, { expiresAt: Date.now() + APPS_CACHE_TTL_MS, apps })
    }
    return apps
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * Build native/web context-menu items for a local Desktop file or folder:
 * - Files: `Open with default app`, `Open with ▸` submenu (detected apps + `Choose another app…`),
 *   and `Reveal in Finder / File Explorer`.
 * - Folders: `Open in Finder / File Explorer`, plus `Open with ▸` submenu (installed editors + `Choose another app…`).
 */
export function buildLocalPathContextEntries(
  filePath: string,
  kind: LocalPathKind,
  apps: readonly DesktopOpenWithApp[],
  t: TranslateFn,
): ContextMenuEntryInput[] {
  if (!hasDesktopLocalFileActions() || !isUsableLocalPath(filePath)) return []

  const displayApps = filterDisplayApps(apps, kind)
  const defaultApp = displayApps.find((a) => a.isDefault) ?? null
  const otherApps = displayApps.filter((a) => !a.isDefault)

  const openWithSubmenu: ContextMenuEntryInput[] = []
  if (defaultApp) {
    openWithSubmenu.push({
      id: `local-open-with-app:${defaultApp.path}`,
      label: t("localFile.defaultBadge", { name: defaultApp.name }),
      icon: "external-link",
      onSelect: () => void runOpenLocalWith(filePath, defaultApp.path, t),
    })
    if (otherApps.length > 0) {
      openWithSubmenu.push({ type: "separator" })
    }
  } else if (kind === "file" && otherApps.length === 0) {
    openWithSubmenu.push({
      id: "local-open-with-default",
      label: t("localFile.defaultApp"),
      icon: "external-link",
      onSelect: () => void runOpenLocalPath(filePath, t),
    })
  }

  for (const app of otherApps) {
    openWithSubmenu.push({
      id: `local-open-with-app:${app.path}`,
      label: app.name,
      onSelect: () => void runOpenLocalWith(filePath, app.path, t),
    })
  }

  if (openWithSubmenu.length > 0) {
    openWithSubmenu.push({ type: "separator" })
  }
  openWithSubmenu.push({
    id: "local-open-with-other",
    label: t("localFile.chooseOtherApp"),
    icon: "folder-open",
    onSelect: () => void runOpenLocalWith(filePath, null, t),
  })

  if (kind === "folder") {
    return [
      {
        id: "local-open-folder-fm",
        label: fileManagerOpenLabel(t),
        icon: "folder-open",
        onSelect: () => void runOpenLocalPath(filePath, t),
      },
      {
        id: "local-open-with",
        label: t("localFile.openWith"),
        icon: "external-link",
        submenu: openWithSubmenu,
      },
    ]
  }

  return [
    {
      id: "local-open-default",
      label: t("localFile.openDefault"),
      icon: "external-link",
      onSelect: () => void runOpenLocalPath(filePath, t),
    },
    {
      id: "local-open-with",
      label: t("localFile.openWith"),
      icon: "code",
      submenu: openWithSubmenu,
    },
    {
      id: "local-reveal-in-folder",
      label: fileManagerRevealLabel(t),
      icon: "folder-open",
      onSelect: () => void runShowLocalInFolder(filePath, t),
    },
  ]
}

/**
 * Open a context menu enriched with local Desktop file/folder actions when `isLocal` is true.
 * - For non-local devices or Web browsers, dispatches synchronously with zero async overhead.
 * - For local Desktop paths, immediately prevents the default browser menu, fetches compatible
 *   apps (0ms cached, ~50ms cold with timeout guard), and pops the native OS context menu.
 */
export function openLocalPathContextMenu(
  event: MouseEvent | React.MouseEvent,
  opts: {
    path: string | null | undefined
    kind: LocalPathKind
    isLocal: boolean
    t: TranslateFn
    desktopOnly?: boolean
    buildEntries: (localEntries: ContextMenuEntryInput[]) => ContextMenuEntryInput[]
  },
): boolean {
  const { path, kind, isLocal, t, desktopOnly = false, buildEntries } = opts
  const usable = isLocal && hasDesktopLocalFileActions() && isUsableLocalPath(path)

  if (!usable) {
    const entries = buildEntries([])
    return desktopOnly ? openDesktopContextMenu(event, entries) : openContextMenu(event, entries)
  }

  // Synchronously suppress the native browser fallback and snapshot cursor coordinates.
  event.preventDefault()
  event.stopPropagation()
  const pos = captureContextMenuPosition(event)

  void fetchLocalOpenWithApps(path, kind).then((apps) => {
    const localEntries = buildLocalPathContextEntries(path, kind, apps, t)
    const entries = buildEntries(localEntries)
    dispatchContextMenuAt(entries, pos, desktopOnly)
  })
  return true
}
