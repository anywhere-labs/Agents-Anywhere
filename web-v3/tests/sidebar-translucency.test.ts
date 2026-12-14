import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  applySidebarTranslucencyToDocument,
  DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL,
  DEFAULT_SIDEBAR_TRANSLUCENCY_MATERIAL,
  normalizeSidebarTranslucencyLevel,
  normalizeSidebarTranslucencyMaterial,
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

  it("normalizes Windows backdrop materials strictly to mica | acrylic with mica as default", () => {
    expect(DEFAULT_SIDEBAR_TRANSLUCENCY_MATERIAL).toBe("mica")
    expect(normalizeSidebarTranslucencyMaterial("mica")).toBe("mica")
    expect(normalizeSidebarTranslucencyMaterial("acrylic")).toBe("acrylic")
    expect(normalizeSidebarTranslucencyMaterial("tabbed")).toBe("mica")
    expect(normalizeSidebarTranslucencyMaterial(undefined)).toBe("mica")
  })

  it("toggles document dataset attributes cleanly including optional Windows material", () => {
    const dataset: Record<string, string | undefined> = {}
    const fakeDoc = { documentElement: { dataset } } as unknown as Document

    applySidebarTranslucencyToDocument(
      fakeDoc,
      { enabled: true, level: 30, material: "acrylic" },
      { persist: false, notify: false }
    )
    expect(dataset.desktopSidebarTranslucent).toBe("true")
    expect(dataset.desktopSidebarTranslucency).toBe("30")
    expect(dataset.desktopSidebarMaterial).toBe("acrylic")

    // Omitting material (e.g. macOS) strips any stale material attribute.
    applySidebarTranslucencyToDocument(fakeDoc, { enabled: true, level: 20 }, { persist: false, notify: false })
    expect(dataset.desktopSidebarTranslucent).toBe("true")
    expect(dataset.desktopSidebarTranslucency).toBe("20")
    expect(dataset.desktopSidebarMaterial).toBeUndefined()

    applySidebarTranslucencyToDocument(
      fakeDoc,
      { enabled: false, level: 30, material: "acrylic" },
      { persist: false, notify: false }
    )
    expect(dataset.desktopSidebarTranslucent).toBeUndefined()
    expect(dataset.desktopSidebarTranslucency).toBeUndefined()
    expect(dataset.desktopSidebarMaterial).toBeUndefined()
  })

  it("removes outer sidebar-container border when translucent and paints a single inset hairline inside sidebar-inner", () => {
    const css = readFileSync(path.join(root, "app/globals.css"), "utf8")
    // macOS under-window vibrancy tiers: Subtle (55%) / Balanced (32%) / Airy (12%) surface tint
    expect(css).toContain('html[data-desktop-sidebar-translucent="true"][data-desktop-sidebar-translucency="10"]')
    expect(css).toContain("rgb(250 250 250 / 55%)")
    expect(css).toContain("rgb(250 250 250 / 32%)")
    expect(css).toContain("rgb(250 250 250 / 12%)")
    expect(css).toContain("rgb(0 0 0 / 55%)")
    expect(css).toContain("rgb(0 0 0 / 32%)")
    expect(css).toContain("rgb(0 0 0 / 12%)")
    // Windows 11 Mica carries its own DWM mask: Subtle (40%) / Balanced (18%) / Airy (pure transparent Mica)
    expect(css).toContain(
      'html[data-desktop-platform="win32"][data-desktop-sidebar-translucent="true"][data-desktop-sidebar-translucency="10"]'
    )
    expect(css).toContain("rgb(250 250 250 / 40%)")
    expect(css).toContain("rgb(250 250 250 / 18%)")
    expect(css).toContain("rgb(0 0 0 / 40%)")
    expect(css).toContain("rgb(0 0 0 / 18%)")
    expect(css).toMatch(
      /html\.dark\[data-desktop-platform="win32"\]\[data-desktop-sidebar-translucent="true"\]\[data-desktop-sidebar-translucency="30"\]\s*\{\s*--sidebar:\s*transparent;\s*\}/
    )
    // Windows 11 Acrylic matches macOS three-tier frosted tints: Subtle (55%) / Balanced (32%) / Airy (12%)
    expect(css).toMatch(
      /html\[data-desktop-platform="win32"\]\[data-desktop-sidebar-translucent="true"\]\[data-desktop-sidebar-material="acrylic"\]\[data-desktop-sidebar-translucency="10"\]\s*\{\s*--sidebar:\s*rgb\(250 250 250 \/ 55%\);\s*\}/
    )
    expect(css).toMatch(
      /html\[data-desktop-platform="win32"\]\[data-desktop-sidebar-translucent="true"\]\[data-desktop-sidebar-material="acrylic"\]\[data-desktop-sidebar-translucency="20"\]\s*\{\s*--sidebar:\s*rgb\(250 250 250 \/ 32%\);\s*\}/
    )
    expect(css).toMatch(
      /html\[data-desktop-platform="win32"\]\[data-desktop-sidebar-translucent="true"\]\[data-desktop-sidebar-material="acrylic"\]\[data-desktop-sidebar-translucency="30"\]\s*\{\s*--sidebar:\s*rgb\(250 250 250 \/ 12%\);\s*\}/
    )
    expect(css).toMatch(
      /html\.dark\[data-desktop-platform="win32"\]\[data-desktop-sidebar-translucent="true"\]\[data-desktop-sidebar-material="acrylic"\]\[data-desktop-sidebar-translucency="10"\]\s*\{\s*--sidebar:\s*rgb\(0 0 0 \/ 55%\);\s*\}/
    )
    expect(css).toMatch(
      /html\.dark\[data-desktop-platform="win32"\]\[data-desktop-sidebar-translucent="true"\]\[data-desktop-sidebar-material="acrylic"\]\[data-desktop-sidebar-translucency="20"\]\s*\{\s*--sidebar:\s*rgb\(0 0 0 \/ 32%\);\s*\}/
    )
    expect(css).toMatch(
      /html\.dark\[data-desktop-platform="win32"\]\[data-desktop-sidebar-translucent="true"\]\[data-desktop-sidebar-material="acrylic"\]\[data-desktop-sidebar-translucency="30"\]\s*\{\s*--sidebar:\s*rgb\(0 0 0 \/ 12%\);\s*\}/
    )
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
