/**
 * Unified context menu dispatcher for `web-v3` & `desktop-v3`:
 *
 * - Inside Agents Anywhere Desktop (`window.aaDesktop.showContextMenu`), EVERY right-click menu
 *   opens a genuine OS-native menu (`Electron.Menu.popup`) that renders natively above all
 *   surfaces (including embedded `WebContentsView` side browsers).
 * - In standard web browsers, `openContextMenu` falls back to an accessible top-layer popover
 *   hosted by `<WebContextMenuHost />`, while `openDesktopContextMenu` leaves prose/link/code
 *   selections untouched so browser-native menus (Translate, Open in New Tab, Inspect) remain intact.
 */

import type * as React from "react"

import {
  contextIconToSymbol,
  isNativeMobileBridgeActive,
  nativeMenu,
} from "@/lib/mobile-embed/native-ui"
import type { NativeMenuOption } from "@/lib/mobile-embed/protocol"
import {
  getDesktopBridge,
  type NativeContextMenuIcon,
  type NativeContextMenuItem,
  type NativeContextMenuPosition,
  type NativeContextMenuRole,
} from "@/lib/platform/desktop"

export type { NativeContextMenuIcon }

export type ContextMenuActionEntry = {
  type?: "normal" | "checkbox" | "radio"
  id: string
  label: string
  icon?: NativeContextMenuIcon
  disabled?: boolean
  destructive?: boolean
  checked?: boolean
  shortcut?: string
  role?: NativeContextMenuRole
  onSelect?: () => void | Promise<void>
  submenu?: readonly ContextMenuEntryInput[]
}

export type ContextMenuEntry = { type: "separator" } | ContextMenuActionEntry

export type ContextMenuEntryInput = ContextMenuEntry | null | undefined | false

export interface WebContextMenuState {
  open: boolean
  x: number
  y: number
  entries: ContextMenuEntry[]
}

const CLOSED_STATE: WebContextMenuState = {
  open: false,
  x: 0,
  y: 0,
  entries: [],
}

let currentState: WebContextMenuState = CLOSED_STATE
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function subscribeWebContextMenu(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getWebContextMenuState(): WebContextMenuState {
  return currentState
}

export function closeWebContextMenu(): void {
  if (!currentState.open) return
  currentState = CLOSED_STATE
  emit()
}

function isSeparator(entry: ContextMenuEntry): entry is { type: "separator" } {
  return entry.type === "separator"
}

/**
 * Drop falsy items, collapse duplicate/leading/trailing separators, and remove empty submenus.
 */
export function normalizeContextMenuEntries(
  raw: readonly ContextMenuEntryInput[],
): ContextMenuEntry[] {
  const collected: ContextMenuEntry[] = []
  for (const item of raw) {
    if (!item) continue
    if (isSeparator(item)) {
      if (collected.length === 0 || isSeparator(collected[collected.length - 1]!)) continue
      collected.push({ type: "separator" })
      continue
    }
    const label = item.label.trim()
    if (!item.id || !label) continue
    if (item.submenu) {
      const sub = normalizeContextMenuEntries(item.submenu)
      if (sub.length === 0) continue
      collected.push({ ...item, label, submenu: sub })
    } else {
      collected.push({ ...item, label })
    }
  }
  while (collected.length > 0 && isSeparator(collected[collected.length - 1]!)) {
    collected.pop()
  }
  return collected
}

/** Serialize normalized entries into Electron-safe `NativeContextMenuItem[]`. */
export function toNativeContextMenuItems(
  entries: readonly ContextMenuEntry[],
): NativeContextMenuItem[] {
  return entries.map((entry): NativeContextMenuItem => {
    if (isSeparator(entry)) {
      return { type: "separator" }
    }
    const submenu = entry.submenu
      ? toNativeContextMenuItems(normalizeContextMenuEntries(entry.submenu))
      : undefined
    return {
      ...(entry.type ? { type: entry.type } : {}),
      id: entry.id,
      label: entry.label,
      ...(entry.icon ? { icon: entry.icon } : {}),
      ...(entry.destructive ? { destructive: true } : {}),
      enabled: !entry.disabled,
      ...(entry.checked !== undefined ? { checked: entry.checked } : {}),
      ...(entry.shortcut ? { accelerator: entry.shortcut } : {}),
      ...(entry.role && !submenu ? { role: entry.role } : {}),
      ...(submenu && submenu.length > 0 ? { submenu } : {}),
    }
  })
}

/** Locate an action entry by id across top-level entries and nested submenus. */
export function findContextMenuEntry(
  entries: readonly ContextMenuEntry[],
  id: string,
): ContextMenuActionEntry | null {
  for (const entry of entries) {
    if (isSeparator(entry)) continue
    if (entry.id === id) return entry
    if (entry.submenu) {
      const found = findContextMenuEntry(normalizeContextMenuEntries(entry.submenu), id)
      if (found) return found
    }
  }
  return null
}

export interface CapturedContextMenuPosition {
  x: number
  y: number
  fromKeyboard: boolean
}

export function captureContextMenuPosition(
  event: MouseEvent | React.MouseEvent,
): CapturedContextMenuPosition {
  const fromKeyboard = event.clientX === 0 && event.clientY === 0
  if (fromKeyboard && event.currentTarget instanceof Element) {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: Math.round(rect.left + Math.min(rect.width / 2, 48)),
      y: Math.round(rect.top + rect.height / 2),
      fromKeyboard: true,
    }
  }
  return {
    x: Math.round(event.clientX),
    y: Math.round(event.clientY),
    fromKeyboard: false,
  }
}

function toMobileMenuOptions(entries: readonly ContextMenuEntry[]): NativeMenuOption[] {
  const options: NativeMenuOption[] = []
  for (const entry of entries) {
    if (isSeparator(entry)) continue
    if (entry.submenu) {
      const sub = toMobileMenuOptions(normalizeContextMenuEntries(entry.submenu))
      options.push(...sub)
      continue
    }
    const symbol = contextIconToSymbol(entry.icon)
    options.push({
      id: entry.id,
      label: entry.label,
      ...(symbol ? { symbol } : {}),
      ...(entry.destructive ? { destructive: true } : {}),
      ...(entry.disabled ? { disabled: true } : {}),
    })
  }
  return options
}

export function dispatchContextMenuAt(
  rawEntries: readonly ContextMenuEntryInput[],
  pos: CapturedContextMenuPosition,
  desktopOnly: boolean,
): boolean {
  const entries = normalizeContextMenuEntries(rawEntries)
  if (entries.length === 0) return false

  if (isNativeMobileBridgeActive()) {
    if (desktopOnly) return false
    const options = toMobileMenuOptions(entries)
    if (options.length === 0) return false
    closeWebContextMenu()
    void nativeMenu({ options })
      .then((chosenId) => {
        if (!chosenId) return
        const match = findContextMenuEntry(entries, chosenId)
        if (match && !match.disabled) {
          void match.onSelect?.()
        }
      })
      .catch(() => undefined)
    return true
  }

  const bridge = getDesktopBridge()
  const showNative = bridge?.showContextMenu
  if (desktopOnly && !showNative) return false

  if (showNative) {
    closeWebContextMenu()
    const nativePos: NativeContextMenuPosition = pos.fromKeyboard
      ? { x: pos.x, y: pos.y, usePosition: true }
      : { x: pos.x, y: pos.y, usePosition: false }
    void showNative(toNativeContextMenuItems(entries), nativePos)
      .then((chosenId) => {
        if (!chosenId) return
        const match = findContextMenuEntry(entries, chosenId)
        if (match && !match.disabled) {
          void match.onSelect?.()
        }
      })
      .catch(() => undefined)
    return true
  }

  currentState = {
    open: true,
    x: pos.x,
    y: pos.y,
    entries,
  }
  emit()
  return true
}

function dispatchEntries(
  event: MouseEvent | React.MouseEvent,
  rawEntries: readonly ContextMenuEntryInput[],
  desktopOnly: boolean,
): boolean {
  const entries = normalizeContextMenuEntries(rawEntries)
  if (entries.length === 0) return false

  if (isNativeMobileBridgeActive()) {
    if (desktopOnly) return false
    event.preventDefault()
    event.stopPropagation()
    return dispatchContextMenuAt(entries, captureContextMenuPosition(event), false)
  }

  const bridge = getDesktopBridge()
  const showNative = bridge?.showContextMenu
  if (desktopOnly && !showNative) return false

  event.preventDefault()
  event.stopPropagation()

  return dispatchContextMenuAt(entries, captureContextMenuPosition(event), desktopOnly)
}

/**
 * Open a native OS context menu on Desktop (`desktop-v3`) or the accessible popover fallback on Web.
 * Use for all application objects (sessions, projects, devices, tabs, files, Drive, terminals, previews, rows).
 */
export function openContextMenu(
  event: MouseEvent | React.MouseEvent,
  entries: readonly ContextMenuEntryInput[],
): boolean {
  return dispatchEntries(event, entries, false)
}

/**
 * Open a native OS context menu ONLY when running inside Desktop Electron.
 * On plain Web browsers, returns `false` without calling `preventDefault()` so the browser's
 * native menu for prose selections, external links, and code blocks remains available.
 */
export function openDesktopContextMenu(
  event: MouseEvent | React.MouseEvent,
  entries: readonly ContextMenuEntryInput[],
): boolean {
  return dispatchEntries(event, entries, true)
}

/** Current non-empty DOM text selection, if any. */
export function selectedPageText(): string {
  if (typeof window === "undefined") return ""
  return window.getSelection()?.toString().trim() ?? ""
}
