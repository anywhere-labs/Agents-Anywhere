import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  formatTableAsCsv,
  formatTableAsMarkdown,
  formatTableAsTsv,
} from "@/components/conversation/markdown-table"
import { MobileBridge } from "@/lib/mobile-embed/bridge"
import {
  hasScrollableLeftAncestor,
  installHorizontalScrollGestureLock,
} from "@/lib/mobile-embed/gesture-lock"
import type { WebToNativeMessage } from "@/lib/mobile-embed/protocol"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("markdown-table serialization helpers", () => {
  it("formats Markdown tables with escaped pipes and padded ragged rows", () => {
    const md = formatTableAsMarkdown({
      headers: ["Agent", "Command | Flags", "Status"],
      rows: [
        ["Claude Code", "claude --print", "OK"],
        ["Codex", "codex | app-server"],
      ],
    })
    expect(md).toBe(
      [
        "| Agent | Command \\| Flags | Status |",
        "| --- | --- | --- |",
        "| Claude Code | claude --print | OK |",
        "| Codex | codex \\| app-server |  |",
      ].join("\n")
    )
  })

  it("formats RFC 4180 CSV with quoted commas, quotes, and newlines", () => {
    const csv = formatTableAsCsv({
      headers: ["Name", "Notes"],
      rows: [
        ["Alpha, Beta", 'Say "hi"'],
        ["Line\nBreak", "Plain"],
      ],
    })
    expect(csv).toBe('Name,Notes\n"Alpha, Beta","Say ""hi"""\n"Line\nBreak",Plain')
  })

  it("formats TSV by normalizing embedded tabs and newlines", () => {
    const tsv = formatTableAsTsv({
      headers: ["Col 1", "Col 2"],
      rows: [["a\tb", "c\nd"]],
    })
    expect(tsv).toBe("Col 1\tCol 2\na b\tc d")
  })

  it("returns empty string for empty tables", () => {
    expect(formatTableAsMarkdown({ headers: [], rows: [] })).toBe("")
    expect(formatTableAsCsv({ headers: [], rows: [] })).toBe("")
    expect(formatTableAsTsv({ headers: [], rows: [] })).toBe("")
  })
})

describe("horizontal scroll gesture lock for native mobile drawers", () => {
  it("detects scrollable-left ancestors and ignores un-scrolled containers", () => {
    // Minimal synthetic DOM elements in Node test runtime
    class FakeNode {
      parentElement: FakeElement | null = null
    }
    class FakeElement extends FakeNode {
      scrollLeft = 0
      scrollWidth = 100
      clientWidth = 100
      dataset: Record<string, string> = {}
    }

    const origElement = globalThis.Element
    const origHTMLElement = globalThis.HTMLElement
    const origNode = globalThis.Node
    const origDoc = globalThis.document
    try {
      ;(globalThis as unknown as { Node: unknown }).Node = FakeNode
      ;(globalThis as unknown as { Element: unknown }).Element = FakeElement
      ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = FakeElement
      const body = new FakeElement()
      const html = new FakeElement()
      ;(globalThis as unknown as { document: unknown }).document = {
        body,
        documentElement: html,
      }

      const scroller = new FakeElement()
      scroller.parentElement = body
      scroller.dataset.aaHscroll = "true"
      scroller.scrollWidth = 640
      scroller.clientWidth = 350

      const cell = new FakeElement()
      cell.parentElement = scroller

      // At scrollLeft = 0, left-edge swipe should still open the sidebar drawer.
      scroller.scrollLeft = 0
      expect(hasScrollableLeftAncestor(cell as unknown as EventTarget)).toBe(false)

      // Once scrolled right, right-swipe must scroll the table back instead of opening the drawer.
      scroller.scrollLeft = 48
      expect(hasScrollableLeftAncestor(cell as unknown as EventTarget)).toBe(true)

      // Non-overflowing container never locks.
      scroller.scrollWidth = 350
      expect(hasScrollableLeftAncestor(cell as unknown as EventTarget)).toBe(false)
    } finally {
      ;(globalThis as unknown as { Node: unknown }).Node = origNode
      ;(globalThis as unknown as { Element: unknown }).Element = origElement
      ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = origHTMLElement
      ;(globalThis as unknown as { document: unknown }).document = origDoc
    }
  })

  it("emits deduplicated chrome.gesture_lock messages through MobileBridge", () => {
    const sent: WebToNativeMessage[] = []
    const bridge = new MobileBridge({
      window: null,
      send: (msg) => sent.push(msg),
    })

    bridge.setHorizontalGestureLock(false) // already false -> no-op
    bridge.setHorizontalGestureLock(true)
    bridge.setHorizontalGestureLock(true) // duplicate -> no-op
    bridge.setHorizontalGestureLock(false)

    expect(sent).toEqual([
      { v: 3, type: "chrome.gesture_lock", horizontal: true },
      { v: 3, type: "chrome.gesture_lock", horizontal: false },
    ])
  })

  it("installs passive touch listeners and releases lock on touchend/touchcancel/uninstall", () => {
    const locks: boolean[] = []
    const listeners = new Map<string, Set<(ev: unknown) => void>>()
    const fakeDoc = {
      addEventListener(type: string, fn: (ev: unknown) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.get(type)?.delete(fn)
      },
    }
    const fakeWin = {
      addEventListener(type: string, fn: (ev: unknown) => void) {
        if (!listeners.has(`win:${type}`)) listeners.set(`win:${type}`, new Set())
        listeners.get(`win:${type}`)!.add(fn)
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.get(`win:${type}`)?.delete(fn)
      },
    }

    const uninstall = installHorizontalScrollGestureLock(
      { setHorizontalGestureLock: (h) => locks.push(h) },
      fakeDoc as unknown as Document,
      fakeWin as unknown as Window
    )

    for (const fn of listeners.get("touchcancel") ?? []) fn({})
    for (const fn of listeners.get("touchend") ?? []) fn({ touches: [] })
    for (const fn of listeners.get("win:blur") ?? []) fn({})
    uninstall()

    expect(locks).toEqual([false, false, false, false])
    expect(listeners.get("touchstart")?.size ?? 0).toBe(0)
    expect(listeners.get("touchend")?.size ?? 0).toBe(0)
    expect(listeners.get("touchcancel")?.size ?? 0).toBe(0)
    expect(listeners.get("win:blur")?.size ?? 0).toBe(0)
  })
})

describe("Android WebView >= M144 table scroll-chain regression guard", () => {
  it("keeps inline markdown table scrollers free of overflow-y-auto and open to vertical chaining", () => {
    const tableSrc = readFileSync(
      path.join(root, "components/conversation/markdown-table.tsx"),
      "utf8"
    )
    const css = readFileSync(path.join(root, "app/globals.css"), "utf8")

    // Inline table scroll container must not carry `overflow-y-auto` (matches `.aa-mobile-embed-sheet .overflow-y-auto`).
    expect(tableSrc).not.toMatch(/data-slot="markdown-table-scroll"[\s\S]{0,400}overflow-y-auto/)
    // Fullscreen modal must stay disabled across both desktop and mobile.
    expect(tableSrc).not.toContain("markdown-table-fullscreen")
    expect(css).toMatch(
      /\.aa-mobile-embed-sheet\s+\[data-slot="markdown-table-scroll"\][\s\S]*?overscroll-behavior-y:\s*auto;/
    )
  })
})
