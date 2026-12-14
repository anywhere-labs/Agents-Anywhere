import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

import {
  SOFT_EDGE_CORE_BLUR_PX,
  SOFT_EDGE_HALO_BLUR_PX,
  SOFT_EDGE_HALO_MAX_WEIGHT,
  SOFT_EDGE_TOP_SCRIM_BLUR_ON,
  TOP_SOFT_EDGE_FADE_PX,
  buildSoftEdgeBlurLayers,
  buildSoftEdgeScrimGradient,
  softEdgeCoreMaskAlpha,
  softEdgeCosine,
  softEdgeHaloMaskAlpha,
  softEdgeScrimOpacityPct,
} from "@/components/ui/progressive-blur"
import { resolveEffectiveHeaderBlur } from "@/lib/ui/header-blur"

function parseBlurPx(value: string | undefined): number {
  const match = value?.match(/blur\(([0-9.]+)px\)/)
  return match ? Number(match[1]) : NaN
}

describe("iOS 27.2 dual-scale soft edge optical curves", () => {
  it("evaluates the C(u) = cos²(πu/2) S-curve and calibrated dual-scale weights", () => {
    expect(softEdgeCosine(0)).toBeCloseTo(1, 6)
    expect(softEdgeCosine(0.5)).toBeCloseTo(0.5, 6)
    expect(softEdgeCosine(1)).toBeCloseTo(0, 6)
    expect(softEdgeCosine(-0.2)).toBe(1)
    expect(softEdgeCosine(1.5)).toBe(0)

    // Core mask clamps to 1 near the top edge and stays crisp in the skirt (u > 0.55).
    expect(softEdgeCoreMaskAlpha(0)).toBe(1)
    expect(softEdgeCoreMaskAlpha(0.6)).toBeLessThan(0.45)
    expect(softEdgeCoreMaskAlpha(1)).toBe(0)

    // Halo weights match calibrated Light (0.66) and Dark (0.52) peaks and midpoints.
    expect(softEdgeHaloMaskAlpha(0, SOFT_EDGE_HALO_MAX_WEIGHT.light)).toBeCloseTo(0.66, 3)
    expect(softEdgeHaloMaskAlpha(0, SOFT_EDGE_HALO_MAX_WEIGHT.dark)).toBeCloseTo(0.52, 3)
    expect(softEdgeHaloMaskAlpha(0.5, SOFT_EDGE_HALO_MAX_WEIGHT.light)).toBeCloseTo(0.297, 2)
    expect(softEdgeHaloMaskAlpha(0.5, SOFT_EDGE_HALO_MAX_WEIGHT.dark)).toBeCloseTo(0.234, 2)
    expect(softEdgeHaloMaskAlpha(1, SOFT_EDGE_HALO_MAX_WEIGHT.light)).toBe(0)

    // S-curve scrim peaks match Light (45%, γ=0.86) and Dark (56%, γ=0.90).
    expect(
      softEdgeScrimOpacityPct(
        0,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.gamma
      )
    ).toBeCloseTo(45, 3)
    expect(
      softEdgeScrimOpacityPct(
        0.5,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.gamma
      )
    ).toBeCloseTo(24.8, 1)
    expect(
      softEdgeScrimOpacityPct(
        0,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.gamma
      )
    ).toBeCloseTo(56, 3)
    expect(
      softEdgeScrimOpacityPct(
        0.5,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.gamma
      )
    ).toBeCloseTo(30.0, 1)
  })

  it("builds exactly two constant-radius blur layers (2.5px core + 30px halo) with safe-area plateaus", () => {
    const layers = buildSoftEdgeBlurLayers({
      direction: "top",
      fadeHeightPx: TOP_SOFT_EDGE_FADE_PX,
    })

    expect(layers).toHaveLength(2)
    expect(TOP_SOFT_EDGE_FADE_PX).toBe(92)

    const [core, halo] = layers
    expect(core?.role).toBe("core")
    expect(parseBlurPx(core?.style.backdropFilter as string)).toBeCloseTo(SOFT_EDGE_CORE_BLUR_PX, 2)
    expect(core?.style.backdropFilter).toBe(core?.style.WebkitBackdropFilter)
    expect(core?.style.maskImage).toBe(core?.style.WebkitMaskImage)
    expect(core?.style.maskImage).toContain("linear-gradient(to bottom, black 0px, black env(safe-area-inset-top, 0px),")
    expect(core?.style.maskImage).toContain("calc(env(safe-area-inset-top, 0px) + 49.1px)")
    expect(core?.style.maskImage).toContain("transparent 100%")

    expect(halo?.role).toBe("halo")
    expect(parseBlurPx(halo?.style.backdropFilter as string)).toBeCloseTo(SOFT_EDGE_HALO_BLUR_PX, 2)
    expect(halo?.style.backdropFilter).toBe(halo?.style.WebkitBackdropFilter)
    expect(halo?.style.maskImage).toBe("var(--soft-edge-halo-mask, var(--soft-edge-halo-mask-light))")
    expect(halo?.style.WebkitMaskImage).toBe(halo?.style.maskImage)
    expect(halo?.style["--soft-edge-halo-mask-light"]).toContain(
      "linear-gradient(to bottom, rgb(0 0 0 / 0.660) 0px, rgb(0 0 0 / 0.660) env(safe-area-inset-top, 0px),"
    )
    expect(halo?.style["--soft-edge-halo-mask-dark"]).toContain(
      "linear-gradient(to bottom, rgb(0 0 0 / 0.520) 0px, rgb(0 0 0 / 0.520) env(safe-area-inset-top, 0px),"
    )
    expect(halo?.style["--soft-edge-halo-mask-light"]).toContain("transparent 100%")
    expect(halo?.style["--soft-edge-halo-mask-dark"]).toContain("transparent 100%")
  })

  it("supports bottom-anchored gradients with safe-area-inset-bottom plateau", () => {
    const bottomScrim = buildSoftEdgeScrimGradient({
      direction: "bottom",
      maxOpacityPct: 88,
      gamma: 1.15,
      fadeHeightPx: 96,
      safeAreaInset: "env(safe-area-inset-bottom, 0px)",
    })
    expect(bottomScrim).toContain(
      "linear-gradient(to top, color-mix(in srgb, var(--background) 88.0%, transparent) 0px, color-mix(in srgb, var(--background) 88.0%, transparent) env(safe-area-inset-bottom, 0px),"
    )
    expect(bottomScrim).toContain("transparent 100%")
    expect(bottomScrim).not.toContain("in oklab")
  })

  it("builds a 16-stop standard sRGB S-curve scrim tapering smoothly to transparent 100%", () => {
    const lightScrim = buildSoftEdgeScrimGradient({
      direction: "top",
      maxOpacityPct: SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.maxOpacityPct,
      gamma: SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.gamma,
      fadeHeightPx: 92,
      safeAreaInset: "env(safe-area-inset-top, 0px)",
    })
    expect(lightScrim).toContain("linear-gradient(to bottom,")
    expect(lightScrim).toContain("color-mix(in srgb, var(--background) 45.0%, transparent) 0px")
    expect(lightScrim).toContain("transparent 100%")
    expect(lightScrim).not.toContain("in oklab")
    expect(lightScrim.match(/color-mix\(/g)?.length).toBe(16)
  })

  it("switches halo mask and scrim tokens cleanly between light and .dark in globals.css", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "app/globals.css"), "utf8")
    expect(css).toContain('[data-slot="progressive-blur"] [data-soft-edge-layer="halo"]')
    expect(css).toContain('.dark [data-slot="progressive-blur"] [data-soft-edge-layer="halo"]')
    expect(css).toContain("--soft-edge-halo-mask: var(--soft-edge-halo-mask-dark);")
    expect(css).toContain('[data-slot="progressive-blur"] [data-soft-edge-layer="scrim"]')
    expect(css).toContain('.dark [data-slot="progressive-blur"] [data-soft-edge-layer="scrim"]')
    expect(css).toContain("--soft-edge-scrim: var(--soft-edge-scrim-dark);")
  })
})

describe("resolveEffectiveHeaderBlur", () => {
  it("disables progressive blur on Desktop when window loses focus, and restores it on focus", () => {
    expect(resolveEffectiveHeaderBlur({ preferenceEnabled: true, isDesktop: true, windowFocused: true })).toBe(true)
    expect(resolveEffectiveHeaderBlur({ preferenceEnabled: true, isDesktop: true, windowFocused: false })).toBe(false)
    expect(resolveEffectiveHeaderBlur({ preferenceEnabled: false, isDesktop: true, windowFocused: true })).toBe(false)
    expect(resolveEffectiveHeaderBlur({ preferenceEnabled: false, isDesktop: true, windowFocused: false })).toBe(false)
  })

  it("keeps web browser behavior controlled purely by the user preference", () => {
    expect(resolveEffectiveHeaderBlur({ preferenceEnabled: true, isDesktop: false, windowFocused: false })).toBe(true)
    expect(resolveEffectiveHeaderBlur({ preferenceEnabled: false, isDesktop: false, windowFocused: true })).toBe(false)
  })
})

describe("Desktop draggable header DOM order", () => {
  it("renders overlaid drag headers after scroll containers so scrolled content never masks app-region: drag", () => {
    const sessionSrc = fs.readFileSync(
      path.resolve(process.cwd(), "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    expect(sessionSrc.lastIndexOf("<ConversationHeader")).toBeGreaterThan(sessionSrc.indexOf("<MessageScroller"))

    const orchesSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/orches/orches-workspace.tsx"),
      "utf8"
    )
    expect(orchesSrc.indexOf('data-slot="orches-header"')).toBeGreaterThan(orchesSrc.indexOf("<MessageScroller"))

    const shellSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/workbench/workbench-shell.tsx"),
      "utf8"
    )
    expect(shellSrc.indexOf("desktop-top-drag-strip")).toBeGreaterThan(shellSrc.indexOf("{children}"))

    const consoleShellSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/console/console-shell.tsx"),
      "utf8"
    )
    expect(consoleShellSrc.indexOf("desktop-top-drag-strip")).toBeGreaterThan(consoleShellSrc.indexOf("{children}"))

    const headerSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/conversation/conversation-header.tsx"),
      "utf8"
    )
    expect(headerSrc).not.toContain("pointer-events-none absolute inset-x-0 top-0")
  })
})
