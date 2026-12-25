import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import {
  applyPwaWcoToDocument,
  computePwaWcoMetrics,
  syncPwaThemeColorMeta,
} from "@/lib/platform/pwa-wco"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function createFakeDoc() {
  const dataset: Record<string, string> = {}
  const props = new Map<string, string>()
  const metas: Array<{ name: string; content: string }> = []
  const doc = {
    documentElement: {
      dataset,
      style: {
        setProperty: (k: string, v: string) => props.set(k, v),
        removeProperty: (k: string) => props.delete(k),
      },
    },
    head: {
      querySelectorAll: () => metas,
      appendChild: (node: { name: string; content: string }) => {
        metas.push(node)
        return node
      },
    },
    createElement: () => ({ name: "", content: "" }),
  }
  return { doc: doc as unknown as Document, dataset, props, metas }
}

describe("Desktop PWA Window Controls Overlay (macOS + Windows)", () => {
  it("declares window-controls-overlay ahead of standalone in site.webmanifest", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(root, "public/site.webmanifest"), "utf8")
    ) as { display: string; display_override: string[] }
    expect(manifest.display).toBe("standalone")
    expect(manifest.display_override[0]).toBe("window-controls-overlay")
    expect(manifest.display_override).toContain("standalone")
  })

  it("computes both left (traffic lights) and right (PWA menu) insets on macOS PWA WCO", () => {
    const metrics = computePwaWcoMetrics({
      visible: true,
      rect: { x: 80, y: 0, width: 1108, height: 38 },
      viewportWidth: 1280,
      isElectron: false,
    })
    expect(metrics).toEqual({
      active: true,
      left: 80,
      right: 92,
      height: 38,
      hasLeft: true,
      hasRight: true,
    })
  })

  it("computes right-only inset (PWA menu + — □ ×) on Windows PWA WCO", () => {
    const metrics = computePwaWcoMetrics({
      visible: true,
      rect: { x: 0, y: 0, width: 1076, height: 36 },
      viewportWidth: 1280,
      isElectron: false,
    })
    expect(metrics).toEqual({
      active: true,
      left: 0,
      right: 204,
      height: 36,
      hasLeft: false,
      hasRight: true,
    })
  })

  it("stays inactive in Electron Desktop, regular browser tabs, and fullscreen WCO", () => {
    expect(
      computePwaWcoMetrics({
        visible: true,
        rect: { x: 80, y: 0, width: 1100, height: 38 },
        viewportWidth: 1280,
        isElectron: true,
      }).active
    ).toBe(false)

    expect(
      computePwaWcoMetrics({
        visible: false,
        rect: { x: 80, y: 0, width: 1100, height: 38 },
        viewportWidth: 1280,
        isElectron: false,
      }).active
    ).toBe(false)

    expect(
      computePwaWcoMetrics({
        visible: true,
        rect: { x: 0, y: 0, width: 0, height: 0 },
        viewportWidth: 1280,
        isElectron: false,
      }).active
    ).toBe(false)
  })

  it("applies and clears data-pwa-wco attributes and --wco-* CSS variables cleanly", () => {
    const { doc, dataset, props } = createFakeDoc()

    applyPwaWcoToDocument(doc, {
      active: true,
      left: 80,
      right: 92,
      height: 38,
      hasLeft: true,
      hasRight: true,
    })
    expect(dataset).toEqual({ pwaWco: "true", pwaWcoLeft: "true", pwaWcoRight: "true" })
    expect(Object.fromEntries(props)).toEqual({
      "--wco-left": "80px",
      "--wco-right": "92px",
      "--wco-height": "38px",
    })

    // Switching to Windows-like geometry removes left flag while keeping right flag.
    applyPwaWcoToDocument(doc, {
      active: true,
      left: 0,
      right: 204,
      height: 36,
      hasLeft: false,
      hasRight: true,
    })
    expect(dataset).toEqual({ pwaWco: "true", pwaWcoRight: "true" })
    expect(props.get("--wco-right")).toBe("204px")

    // Disabling WCO removes all attributes & custom properties.
    applyPwaWcoToDocument(doc, {
      active: false,
      left: 0,
      right: 0,
      height: 0,
      hasLeft: false,
      hasRight: false,
    })
    expect(dataset).toEqual({})
    expect(props.size).toBe(0)
  })

  it("syncs meta[name=theme-color] for dark, light and paper themes", () => {
    const { doc, metas } = createFakeDoc()
    syncPwaThemeColorMeta(doc, "dark")
    expect(metas).toEqual([{ name: "theme-color", content: "#000000" }])

    syncPwaThemeColorMeta(doc, "light")
    expect(metas).toEqual([{ name: "theme-color", content: "#ffffff" }])

    syncPwaThemeColorMeta(doc, "paper")
    expect(metas).toEqual([{ name: "theme-color", content: "#F8F2E4" }])
  })
})
