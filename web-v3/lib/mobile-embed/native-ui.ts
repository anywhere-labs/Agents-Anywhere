// `MobileNativeUiAdapter`: bridges web overlays (toasts, confirm dialogs, context/three-dot menus,
// simple rename/new-folder prompts, image lightboxes, external links, port previews, PDF/Office files)
// to native `aa.native/3` `ui.*` & `nav.*` messages so embedded pages have zero web-wrapper tells.

import { isValidElement, type ReactNode } from "react"

import type { NativeContextMenuIcon } from "@/lib/platform/desktop"

import { getMobileBridge, isNativeMobileBridgeActive, type MobileBridge } from "./bridge"
import type { NativeMenuOption, ToastTone } from "./protocol"

const ICON_TO_SF_SYMBOL: Partial<Record<NativeContextMenuIcon, string>> = {
  copy: "doc.on.doc",
  trash: "trash",
  pencil: "pencil",
  pin: "pin",
  "pin-off": "pin.slash",
  "folder-open": "folder",
  "folder-input": "folder",
  folder: "folder",
  file: "doc",
  "external-link": "arrow.up.right.square",
  "square-pen": "square.and.pencil",
  "arrow-up": "arrow.up",
  "arrow-down": "arrow.down",
  "arrow-left": "arrow.left",
  "arrow-right": "arrow.right",
  refresh: "arrow.clockwise",
  download: "arrow.down.circle",
  link: "link",
  unlink: "link.badge.plus",
  archive: "archivebox",
  "archive-restore": "tray.and.arrow.up",
  terminal: "terminal",
  plus: "plus",
  "git-fork": "tuningfork",
  x: "xmark",
  globe: "globe",
  lock: "lock",
  laptop: "laptopcomputer",
  code: "chevron.left.forwardslash.chevron.right",
  shrink: "arrow.down.right.and.arrow.up.left",
}

const NATIVE_DOCUMENT_EXT = /\.(pdf|docx?|xlsx?|pptx?|pages|numbers|key|odt|ods|odp|rtf)$/i

export function isNativeExternalDocumentPath(path: string): boolean {
  return NATIVE_DOCUMENT_EXT.test(path.trim())
}

export function contextIconToSymbol(icon?: NativeContextMenuIcon): string | undefined {
  if (!icon) return undefined
  return ICON_TO_SF_SYMBOL[icon]
}

/** Extract clean plain text from a ReactNode (for native Alert/Toast/Confirm titles & messages). */
export function reactNodeToPlainText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return ""
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) {
    return node.map(reactNodeToPlainText).filter(Boolean).join(" ")
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return reactNodeToPlainText(node.props?.children)
  }
  return ""
}

export function normalizeSonnerTone(type?: string): ToastTone {
  switch (type) {
    case "success":
      return "success"
    case "info":
      return "info"
    case "warning":
      return "warning"
    case "error":
      return "error"
    default:
      return "default"
  }
}

export function nativeToast(
  message: string,
  tone: ToastTone = "default",
  bridge: MobileBridge = getMobileBridge()
): void {
  const trimmed = message.trim()
  if (!trimmed) return
  bridge.uiToast(trimmed, tone)
}

export function nativeConfirm(
  params: {
    title: string
    message?: string
    confirmLabel: string
    cancelLabel?: string
    destructive?: boolean
  },
  bridge: MobileBridge = getMobileBridge()
): Promise<boolean> {
  return bridge.uiConfirm(params)
}

export function nativeMenu(
  params: {
    title?: string
    options: NativeMenuOption[]
  },
  bridge: MobileBridge = getMobileBridge()
): Promise<string | null> {
  return bridge.uiMenu(params)
}

export function nativePrompt(
  params: {
    title: string
    message?: string
    placeholder?: string
    initialValue?: string
    confirmLabel?: string
  },
  bridge: MobileBridge = getMobileBridge()
): Promise<string | null> {
  return bridge.uiPrompt(params)
}

export function nativeImageViewer(
  params: {
    title?: string
    dataBase64?: string
    path?: string
    deviceId?: string
  },
  bridge: MobileBridge = getMobileBridge()
): void {
  bridge.uiImageViewer(params)
}

export function nativeOpenLink(url: string, bridge: MobileBridge = getMobileBridge()): void {
  bridge.navOpenLink(url)
}

export function nativeOpenPreview(url: string, bridge: MobileBridge = getMobileBridge()): void {
  bridge.navOpenPreview(url)
}

export function nativeOpenFile(
  deviceId: string,
  path: string,
  line?: number,
  bridge: MobileBridge = getMobileBridge()
): void {
  bridge.navOpenFile(deviceId, path, line)
}

export function nativeDownloadFile(
  deviceId: string,
  path: string,
  filename?: string,
  bridge: MobileBridge = getMobileBridge()
): void {
  bridge.navDownloadFile(deviceId, path, filename)
}

export function nativeOpenPanel(
  opts: { tab: string; path?: string; slotId?: string; terminalId?: string },
  bridge: MobileBridge = getMobileBridge()
): void {
  bridge.navOpenPanel(opts)
}

export function nativeOpenDrive(refOrPath: string, bridge: MobileBridge = getMobileBridge()): void {
  bridge.navOpenDrive(refOrPath)
}

export async function blobUrlToBase64(blobUrl: string): Promise<string | null> {
  try {
    if (blobUrl.startsWith("data:")) {
      const comma = blobUrl.indexOf(",")
      return comma >= 0 ? blobUrl.slice(comma + 1) : null
    }
    const res = await fetch(blobUrl)
    const buf = new Uint8Array(await res.arrayBuffer())
    let binary = ""
    const chunk = 0x8000
    for (let i = 0; i < buf.byteLength; i += chunk) {
      binary += String.fromCharCode(...buf.subarray(i, i + chunk))
    }
    return btoa(binary)
  } catch {
    return null
  }
}

export { isNativeMobileBridgeActive }
