import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  applySidebarTranslucencyToDocument,
  DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL,
  normalizeSidebarTranslucencyLevel,
} from "@/lib/platform/sidebar-translucency"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Desktop sidebar translucency helper and seam CSS discipline", () => {
  it("normalizes translucency levels strictly to 10 | 20 | 30 with 20 as default", () => {
    expect(DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL).toBe(20)
    expect(normalizeSidebarTranslucencyLevel(10)).toBe(10)
    expect(normalizeSidebarTranslucencyLevel(20)).toBe(20)
    expect(normalizeSidebarTranslucencyLevel(30)).toBe(30)
    expect(normalizeSidebarTranslucencyLevel(50)).toBe(20)
    expect(normalizeSidebarTranslucencyLevel(undefined)).toBe(20)
  })

  it("toggles document dataset attributes cleanly", () => {
    const dataset: Record<string, string | undefined> = {}
    const fakeDoc = { documentElement: { dataset } } as unknown as Document

    applySidebarTranslucencyToDocument(fakeDoc, { enabled: true, level: 30 }, { persist: false, notify: false })
    expect(dataset.desktopSidebarTranslucent).toBe("true")
    expect(dataset.desktopSidebarTranslucency).toBe("30")

    applySidebarTranslucencyToDocument(fakeDoc, { enabled: false, level: 30 }, { persist: false, notify: false })
    expect(dataset.desktopSidebarTranslucent).toBeUndefined()
    expect(dataset.desktopSidebarTranslucency).toBeUndefined()
  })

  it("removes outer sidebar-container border when translucent and paints a single inset hairline inside sidebar-inner", () => {
    const css = readFileSync(path.join(root, "app/globals.css"), "utf8")
    // 10% / 20% / 30% transparency => 90% / 80% / 70% surface opacity in both light and dark themes
    expect(css).toContain('html[data-desktop-sidebar-translucent="true"][data-desktop-sidebar-translucency="10"]')
    expect(css).toContain("rgb(250 250 250 / 90%)")
    expect(css).toContain("rgb(250 250 250 / 80%)")
    expect(css).toContain("rgb(250 250 250 / 70%)")
    expect(css).toContain("rgb(0 0 0 / 90%)")
    expect(css).toContain("rgb(0 0 0 / 80%)")
    expect(css).toContain("rgb(0 0 0 / 70%)")
    // Single seam hairline invariant: strip outer container border-right so no 1px gap or doubled divider appears
    expect(css).toMatch(
      /html\[data-desktop-sidebar-translucent="true"\]\s+\[data-slot="sidebar-container"\]\[data-side="left"\]\s*\{\s*border-right-width:\s*0;\s*\}/
    )
    expect(css).toContain("box-shadow: inset -1px 0 0 var(--sidebar-seam);")
    // Keep non-workbench pages opaque and mobile drawer opaque
    expect(css).toContain('html[data-desktop-sidebar-translucent="true"]:has([data-workbench-shell]) body')
    expect(css).toContain('html[data-desktop-sidebar-translucent="true"] [data-slot="sidebar"][data-mobile="true"]')
  })
})
