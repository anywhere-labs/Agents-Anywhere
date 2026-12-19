import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

import {
  DEFAULT_TOP_BAR_HEIGHT_PX,
  SOFT_EDGE_CORE_BLUR_PX,
  SOFT_EDGE_FINE_BLUR_PX,
  SOFT_EDGE_HALO_BLUR_PX,
  SOFT_EDGE_HALO_CURVE,
  SOFT_EDGE_HALO_MAX_WEIGHT,
  SOFT_EDGE_TOP_SCRIM_BLUR_ON,
  SOFT_EDGE_VARIANT_EXTENSIONS,
  TOP_SOFT_EDGE_FADE_PX,
  buildSoftEdgeBlurLayers,
  buildSoftEdgeScrimGradient,
  computeSoftEdgeScrollReveal,
  resolveSoftEdgeExtensions,
  softEdgeCoreMaskAlpha,
  softEdgeCosine,
  softEdgeFineMaskAlpha,
  softEdgeHaloMaskAlpha,
  softEdgeScrimOpacityPct,
} from "@/components/ui/progressive-blur"
import { resolveEffectiveHeaderBlur } from "@/lib/ui/header-blur"

function parseBlurPx(value: string | undefined): number {
  const match = value?.match(/blur\(([0-9.]+)px\)/)
  return match ? Number(match[1]) : NaN
}

describe("iOS 27.2 three-scale soft edge optical curves", () => {
  it("evaluates the C(u) = (1 + cos(πu))/2 basis and calibrated fine/core/halo/scrim weights", () => {
    expect(softEdgeCosine(0)).toBeCloseTo(1, 6)
    expect(softEdgeCosine(0.5)).toBeCloseTo(0.5, 6)
    expect(softEdgeCosine(1)).toBeCloseTo(0, 6)
    expect(softEdgeCosine(-0.2)).toBe(1)
    expect(softEdgeCosine(1.5)).toBe(0)

    // Fine 0.65px mask stays full over u <= 0.49 and eases smoothly to 0 by u = 0.98.
    expect(softEdgeFineMaskAlpha(0)).toBe(1)
    expect(softEdgeFineMaskAlpha(0.49)).toBeCloseTo(1, 6)
    expect(softEdgeFineMaskAlpha(0.735)).toBeCloseTo(0.5, 2)
    expect(softEdgeFineMaskAlpha(0.98)).toBeCloseTo(0, 6)
    expect(softEdgeFineMaskAlpha(1)).toBe(0)

    // Core 2px mask follows min(1, 1.13 * C(u)^0.74).
    expect(softEdgeCoreMaskAlpha(0)).toBe(1)
    expect(softEdgeCoreMaskAlpha(0.5)).toBeCloseTo(1.13 * Math.pow(0.5, 0.74), 4)
    expect(softEdgeCoreMaskAlpha(1)).toBe(0)

    // Halo 30px weights match Light (0.71, C^1.36) and Dark (0.62, C^1.50).
    expect(
      softEdgeHaloMaskAlpha(0, SOFT_EDGE_HALO_CURVE.light.maxWeight, SOFT_EDGE_HALO_CURVE.light.exponent)
    ).toBeCloseTo(0.71, 3)
    expect(
      softEdgeHaloMaskAlpha(0, SOFT_EDGE_HALO_CURVE.dark.maxWeight, SOFT_EDGE_HALO_CURVE.dark.exponent)
    ).toBeCloseTo(0.62, 3)
    expect(
      softEdgeHaloMaskAlpha(0.5, SOFT_EDGE_HALO_CURVE.light.maxWeight, SOFT_EDGE_HALO_CURVE.light.exponent)
    ).toBeCloseTo(0.71 * Math.pow(0.5, 1.36), 4)
    expect(
      softEdgeHaloMaskAlpha(0.5, SOFT_EDGE_HALO_CURVE.dark.maxWeight, SOFT_EDGE_HALO_CURVE.dark.exponent)
    ).toBeCloseTo(0.62 * Math.pow(0.5, 1.5), 4)
    expect(softEdgeHaloMaskAlpha(1, SOFT_EDGE_HALO_MAX_WEIGHT.light)).toBe(0)

    // S-curve scrim peaks match Light (48%, γ=0.90) and Dark (62%, γ=0.90).
    expect(
      softEdgeScrimOpacityPct(
        0,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.gamma
      )
    ).toBeCloseTo(48, 3)
    expect(
      softEdgeScrimOpacityPct(
        0.5,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.light.gamma
      )
    ).toBeCloseTo(48 * Math.pow(0.5, 0.9), 2)
    expect(
      softEdgeScrimOpacityPct(
        0,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.gamma
      )
    ).toBeCloseTo(62, 3)
    expect(
      softEdgeScrimOpacityPct(
        0.5,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.maxOpacityPct,
        SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark.gamma
      )
    ).toBeCloseTo(62 * Math.pow(0.5, 0.9), 2)
  })

  it("resolves compact / regular / spacious presets, uniform numeric extensions, and per-layer overrides", () => {
    expect(DEFAULT_TOP_BAR_HEIGHT_PX).toBe(56)
    expect(TOP_SOFT_EDGE_FADE_PX).toBe(92)
    expect(resolveSoftEdgeExtensions("compact")).toEqual(SOFT_EDGE_VARIANT_EXTENSIONS.compact)
    expect(resolveSoftEdgeExtensions("regular")).toEqual(SOFT_EDGE_VARIANT_EXTENSIONS.regular)
    expect(resolveSoftEdgeExtensions("spacious")).toEqual(SOFT_EDGE_VARIANT_EXTENSIONS.spacious)
    expect(resolveSoftEdgeExtensions("regular", 36)).toEqual({ halo: 36, core: 36, fine: 36, scrim: 36 })
    expect(resolveSoftEdgeExtensions("regular", { halo: 12, core: 20 })).toEqual({
      halo: 12,
      core: 20,
      fine: SOFT_EDGE_VARIANT_EXTENSIONS.regular.fine,
      scrim: SOFT_EDGE_VARIANT_EXTENSIONS.regular.scrim,
    })
    expect(resolveSoftEdgeExtensions("compact", -10)).toEqual({ halo: 0, core: 0, fine: 0, scrim: 0 })
  })

  it("computes smooth 0..1 top-of-list reveal progress over the first 16px of scroll", () => {
    expect(computeSoftEdgeScrollReveal(-20)).toBe(0)
    expect(computeSoftEdgeScrollReveal(0)).toBe(0)
    expect(computeSoftEdgeScrollReveal(8)).toBeCloseTo(0.5, 4)
    expect(computeSoftEdgeScrollReveal(16)).toBe(1)
    expect(computeSoftEdgeScrollReveal(400)).toBe(1)
    expect(computeSoftEdgeScrollReveal(Number.NaN)).toBe(0)
  })

  it("builds three constant-radius blur layers (0.65px fine -> 2px core -> 30px halo) with safe-area plateaus", () => {
    const layers = buildSoftEdgeBlurLayers({
      direction: "top",
      barHeight: 56,
      variant: "regular",
    })

    expect(layers).toHaveLength(3)
    const [fine, core, halo] = layers

    expect(fine?.role).toBe("fine")
    expect(parseBlurPx(fine?.style.backdropFilter as string)).toBeCloseTo(SOFT_EDGE_FINE_BLUR_PX, 2)
    expect(fine?.style.backdropFilter).toBe(fine?.style.WebkitBackdropFilter)
    expect(fine?.style.maskImage).toBe(fine?.style.WebkitMaskImage)
    expect(fine?.fadeHeightPx).toBe(56 + SOFT_EDGE_VARIANT_EXTENSIONS.regular.fine)
    expect(fine?.boxHeightPx).toBe(92)
    expect(fine?.style.height).toBe("calc(env(safe-area-inset-top, 0px) + 92px)")
    expect(fine?.style.maskImage).toContain(
      "linear-gradient(to bottom, black 0px, black env(safe-area-inset-top, 0px),"
    )
    expect(fine?.style.maskImage).toContain("transparent 100%")

    expect(core?.role).toBe("core")
    expect(parseBlurPx(core?.style.backdropFilter as string)).toBeCloseTo(SOFT_EDGE_CORE_BLUR_PX, 2)
    expect(core?.fadeHeightPx).toBe(56 + SOFT_EDGE_VARIANT_EXTENSIONS.regular.core)
    expect(core?.boxHeightPx).toBe(92)
    expect(core?.style.backdropFilter).toBe(core?.style.WebkitBackdropFilter)
    expect(core?.style.maskImage).toBe(core?.style.WebkitMaskImage)
    expect(core?.style.maskImage).toContain(
      `transparent calc(env(safe-area-inset-top, 0px) + ${(56 + SOFT_EDGE_VARIANT_EXTENSIONS.regular.core).toFixed(1)}px), transparent 100%`
    )

    expect(halo?.role).toBe("halo")
    expect(parseBlurPx(halo?.style.backdropFilter as string)).toBeCloseTo(SOFT_EDGE_HALO_BLUR_PX, 2)
    expect(halo?.fadeHeightPx).toBe(56 + SOFT_EDGE_VARIANT_EXTENSIONS.regular.halo)
    expect(halo?.boxHeightPx).toBe(92)
    expect(halo?.style.backdropFilter).toBe(halo?.style.WebkitBackdropFilter)
    expect(halo?.style.maskImage).toBe("var(--soft-edge-halo-mask, var(--soft-edge-halo-mask-light))")
    expect(halo?.style.WebkitMaskImage).toBe(halo?.style.maskImage)
    expect(halo?.style["--soft-edge-halo-mask-light"]).toContain(
      "linear-gradient(to bottom, rgb(0 0 0 / 0.710) 0px, rgb(0 0 0 / 0.710) env(safe-area-inset-top, 0px),"
    )
    expect(halo?.style["--soft-edge-halo-mask-dark"]).toContain(
      "linear-gradient(to bottom, rgb(0 0 0 / 0.620) 0px, rgb(0 0 0 / 0.620) env(safe-area-inset-top, 0px),"
    )
    expect(halo?.style["--soft-edge-halo-mask-light"]).toContain("transparent 100%")
    expect(halo?.style["--soft-edge-halo-mask-dark"]).toContain("transparent 100%")
  })

  it("supports per-layer element heights and 2-layer compact stacks without double-counting safe area", () => {
    const compactTwoLayer = buildSoftEdgeBlurLayers({
      direction: "top",
      barHeight: 48,
      variant: "compact",
      layers: 2,
      safeAreaInset: "0px",
    })
    expect(compactTwoLayer).toHaveLength(2)
    expect(compactTwoLayer.map((l) => l.role)).toEqual(["core", "halo"])
    expect(compactTwoLayer[0]?.boxHeightPx).toBe(48 + SOFT_EDGE_VARIANT_EXTENSIONS.compact.core)
    expect(compactTwoLayer[0]?.style.height).toBe(`${48 + SOFT_EDGE_VARIANT_EXTENSIONS.compact.core}px`)
    expect(compactTwoLayer[1]?.boxHeightPx).toBe(48 + SOFT_EDGE_VARIANT_EXTENSIONS.compact.halo)
    expect(compactTwoLayer[1]?.style.height).toBe(`${48 + SOFT_EDGE_VARIANT_EXTENSIONS.compact.halo}px`)
    expect(compactTwoLayer[0]?.style.maskImage).not.toContain("safe-area-inset-top")

    const explicitPerLayer = buildSoftEdgeBlurLayers({
      direction: "top",
      barHeight: 56,
      variant: "regular",
      layers: 3,
      layerSizing: "per-layer",
    })
    expect(explicitPerLayer.map((l) => l.boxHeightPx)).toEqual([
      56 + SOFT_EDGE_VARIANT_EXTENSIONS.regular.fine,
      56 + SOFT_EDGE_VARIANT_EXTENSIONS.regular.core,
      56 + SOFT_EDGE_VARIANT_EXTENSIONS.regular.halo,
    ])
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
    expect(lightScrim).toContain("color-mix(in srgb, var(--background) 48.0%, transparent) 0px")
    expect(lightScrim).toContain("transparent 100%")
    expect(lightScrim).not.toContain("in oklab")
    expect(lightScrim.match(/color-mix\(/g)?.length).toBe(16)
  })

  it("wires dark/light tokens, @supports fallback, 16px scroll-timeline reveal, and mobile-embed isolation in globals.css", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "app/globals.css"), "utf8")
    expect(css).toContain('[data-slot="progressive-blur"] [data-soft-edge-layer="halo"]')
    expect(css).toContain('.dark [data-slot="progressive-blur"] [data-soft-edge-layer="halo"]')
    expect(css).toContain("--soft-edge-halo-mask: var(--soft-edge-halo-mask-dark);")
    expect(css).toContain('[data-slot="progressive-blur"] [data-soft-edge-layer="scrim"]')
    expect(css).toContain('.dark [data-slot="progressive-blur"] [data-soft-edge-layer="scrim"]')
    expect(css).toContain("--soft-edge-scrim: var(--soft-edge-scrim-dark);")

    // Pure gradient fallback when backdrop-filter is unsupported.
    expect(css).toContain("@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))")
    expect(css).toContain("--soft-edge-scrim-fallback-light")
    expect(css).toContain("--soft-edge-scrim-fallback-dark")

    // Compositor-driven 0..16px scroll reveal on sibling layers (never parent container),
    // reduced-motion discrete switch, positive single-active-scroller opt-in, and stale-timeline reset.
    expect(css).toContain("timeline-scope: --aa-soft-edge-scroll;")
    expect(css).toContain('[data-soft-edge-scroller][data-soft-edge-scroller-active="true"]')
    expect(css).toContain("scroll-timeline: --aa-soft-edge-scroll block;")
    expect(css).toContain("animation-range: 0px 16px;")
    expect(css).toContain("animation-timing-function: steps(1, end);")
    expect(css).toContain('[data-soft-edge-scrollable="false"]')
    expect(css).toContain('[data-scroll-reveal="true"]')

    // Mobile-embed top-blur suppression scoped strictly under html[data-mobile-embed="true"].
    expect(css).toContain('html[data-mobile-embed="true"] [data-slot="progressive-blur"][data-direction="top"]')

    const scrollHelperSrc = fs.readFileSync(path.resolve(process.cwd(), "lib/ui/soft-edge-scroll.ts"), "utf8")
    expect(scrollHelperSrc).toContain('candidate.closest("[data-soft-edge-scroll-scope]") === scope')
    expect(scrollHelperSrc).toContain("data-soft-edge-scroller-active")
    expect(scrollHelperSrc).toContain("data-soft-edge-scrollable")
    expect(scrollHelperSrc).toContain("activeScroller.contains(record.target)")
    expect(scrollHelperSrc).toContain("didChildrenChange")
    expect(scrollHelperSrc).toContain('"resize"')

    const compSrc = fs.readFileSync(path.resolve(process.cwd(), "components/ui/progressive-blur.tsx"), "utf8")
    expect(compSrc).toContain("MAX_TOP_SPEC_CACHE_ENTRIES")
    expect(compSrc).toContain("useIsomorphicLayoutEffect")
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

describe("Desktop draggable header DOM order and scroll-scope wiring", () => {
  it("renders overlaid drag headers after scroll containers and wires scroll-reveal scopes cleanly", () => {
    const sessionSrc = fs.readFileSync(
      path.resolve(process.cwd(), "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    expect(sessionSrc.lastIndexOf("<ConversationHeader")).toBeGreaterThan(sessionSrc.indexOf("<MessageScroller"))
    expect(sessionSrc).toContain('data-soft-edge-scroll-scope=""')
    expect(sessionSrc).toContain('data-soft-edge-scroller=""')

    const orchesSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/orches/orches-workspace.tsx"),
      "utf8"
    )
    expect(orchesSrc.indexOf('data-slot="orches-header"')).toBeGreaterThan(orchesSrc.indexOf("<MessageScroller"))
    expect(orchesSrc).toContain('data-soft-edge-scroll-scope=""')
    expect(orchesSrc).toContain('data-soft-edge-scroller=""')

    const shellSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/workbench/workbench-shell.tsx"),
      "utf8"
    )
    expect(shellSrc.indexOf("desktop-top-drag-strip")).toBeGreaterThan(shellSrc.indexOf("{children}"))
    expect(shellSrc).toContain("data-soft-edge-scroll-scope={!hideMobileBar")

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
