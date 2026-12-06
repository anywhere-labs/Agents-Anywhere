import { afterEach, describe, expect, it, vi } from "vitest"

import {
  closeWebContextMenu,
  findContextMenuEntry,
  getWebContextMenuState,
  normalizeContextMenuEntries,
  openContextMenu,
  openDesktopContextMenu,
  toNativeContextMenuItems,
} from "@/lib/platform/context-menu"
import type { DesktopBridge, NativeContextMenuItem } from "@/lib/platform/desktop"

function makeMouseEvent(x = 120, y = 240) {
  let prevented = false
  let stopped = false
  return {
    event: {
      clientX: x,
      clientY: y,
      preventDefault: () => {
        prevented = true
      },
      stopPropagation: () => {
        stopped = true
      },
    } as unknown as MouseEvent,
    wasPrevented: () => prevented,
    wasStopped: () => stopped,
  }
}

describe("context menu dispatcher", () => {
  afterEach(() => {
    closeWebContextMenu()
    if (typeof window !== "undefined") {
      delete window.aaDesktop
    }
  })

  it("normalizes entries by stripping falsy values, duplicate/dangling separators, and empty submenus", () => {
    const normalized = normalizeContextMenuEntries([
      false,
      { type: "separator" },
      { id: "pin", label: "  置顶  " },
      { type: "separator" },
      null,
      { type: "separator" },
      { id: "emptySub", label: "Sub", submenu: [false, { type: "separator" }] },
      { id: "more", label: "更多", submenu: [{ type: "separator" }, { id: "copy", label: "复制" }] },
      { type: "separator" },
    ])

    expect(normalized).toHaveLength(3)
    expect(normalized[0]).toMatchObject({ id: "pin", label: "置顶" })
    expect(normalized[1]).toEqual({ type: "separator" })
    expect(normalized[2]).toMatchObject({ id: "more", label: "更多" })
    expect(findContextMenuEntry(normalized, "copy")).toMatchObject({ id: "copy", label: "复制" })
  })

  it("serializes entries into NativeContextMenuItem format", () => {
    const native = toNativeContextMenuItems(
      normalizeContextMenuEntries([
        { id: "pin", label: "置顶", icon: "pin", disabled: true },
        { type: "separator" },
        { id: "copy", label: "复制", icon: "copy", role: "copy" },
        { id: "delete", label: "删除", icon: "trash", destructive: true },
      ]),
    )
    expect(native).toEqual<NativeContextMenuItem[]>([
      { id: "pin", label: "置顶", icon: "pin", enabled: false },
      { type: "separator" },
      { id: "copy", label: "复制", icon: "copy", enabled: true, role: "copy" },
      { id: "delete", label: "删除", icon: "trash", destructive: true, enabled: true },
    ])
  })

  it("dispatches through window.aaDesktop.showContextMenu on Desktop and invokes selected handler", async () => {
    const showContextMenu = vi.fn(async () => "rename")
    const onRename = vi.fn()
    const onDelete = vi.fn()
    ;(globalThis as unknown as { window: { aaDesktop?: Partial<DesktopBridge> } }).window = {
      aaDesktop: { showContextMenu },
    }

    const { event, wasPrevented, wasStopped } = makeMouseEvent(100, 150)
    const handled = openContextMenu(event, [
      { id: "rename", label: "重命名", onSelect: onRename },
      { type: "separator" },
      { id: "delete", label: "删除", destructive: true, onSelect: onDelete },
    ])

    expect(handled).toBe(true)
    expect(wasPrevented()).toBe(true)
    expect(wasStopped()).toBe(true)
    expect(getWebContextMenuState().open).toBe(false)
    expect(showContextMenu).toHaveBeenCalledTimes(1)

    await Promise.resolve()
    expect(onRename).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it("falls back to WebContextMenuHost on plain browsers and keeps openDesktopContextMenu non-intercepting", () => {
    ;(globalThis as unknown as { window: { aaDesktop?: Partial<DesktopBridge> } }).window = {}

    const web = makeMouseEvent(80, 90)
    expect(openContextMenu(web.event, [{ id: "pin", label: "置顶" }])).toBe(true)
    expect(web.wasPrevented()).toBe(true)
    expect(getWebContextMenuState()).toMatchObject({ open: true, x: 80, y: 90 })

    const desktopOnly = makeMouseEvent(40, 50)
    expect(openDesktopContextMenu(desktopOnly.event, [{ id: "copy", label: "复制" }])).toBe(false)
    expect(desktopOnly.wasPrevented()).toBe(false)
  })
})
