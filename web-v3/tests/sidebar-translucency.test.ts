import { describe, expect, it } from "vitest"

import {
  applySidebarTranslucencyToDocument,
  DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL,
  DEFAULT_SIDEBAR_TRANSLUCENCY_MATERIAL,
  normalizeSidebarTranslucencyLevel,
  normalizeSidebarTranslucencyMaterial,
} from "@/lib/platform/sidebar-translucency"

describe("Desktop sidebar translucency helper", () => {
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
})
