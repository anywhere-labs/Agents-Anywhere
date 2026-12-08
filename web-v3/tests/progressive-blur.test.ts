import { describe, expect, it } from "vitest"

import { buildEasedScrimGradient, buildProgressiveBlurLayers } from "@/components/ui/progressive-blur"

function parseBlurPx(value: string | undefined): number {
  const match = value?.match(/blur\(([0-9.]+)px\)/)
  return match ? Number(match[1]) : NaN
}

describe("buildProgressiveBlurLayers", () => {
  it("produces full-height edge-anchored monotonically attenuating top blur layers with smootherstep masks", () => {
    const layers = buildProgressiveBlurLayers({
      height: 128,
      layerCount: 10,
      maxBlur: 5.5,
      minBlur: 0.25,
      overlap: 20,
      gamma: 1.9,
      direction: "top",
    })

    expect(layers).toHaveLength(10)
    expect(layers[0]?.style.top).toBe("0px")
    expect(layers[0]?.style.bottom).toBeUndefined()
    expect(layers[0]?.style.height).toBe("128px")
    expect(layers[0]?.style.maskImage).toContain("to bottom, black 0.0%")
    expect(layers.at(-1)?.style.maskImage).toContain("transparent 100.0%")

    const blurs = layers.map((layer) => parseBlurPx(layer.style.backdropFilter as string))
    expect(blurs[0]).toBeCloseTo(5.5, 2)
    expect(blurs.at(-1)).toBeCloseTo(0.25, 2)
    for (let i = 1; i < blurs.length; i += 1) {
      expect(blurs[i]).toBeLessThan(blurs[i - 1]!)
      expect(blurs[i]).toBeGreaterThan(0)
    }
    for (const layer of layers) {
      expect(layer.style.top).toBe("0px")
      expect(layer.style.height).toBe("128px")
      expect(layer.style.backdropFilter).toBe(layer.style.WebkitBackdropFilter)
      expect(layer.style.maskImage).toBe(layer.style.WebkitMaskImage)
    }
  })

  it("anchors bottom blur layers to the bottom edge with upward smootherstep masks", () => {
    const layers = buildProgressiveBlurLayers({
      height: 112,
      layerCount: 8,
      maxBlur: 4.5,
      minBlur: 0.25,
      overlap: 18,
      gamma: 1.9,
      direction: "bottom",
    })

    expect(layers).toHaveLength(8)
    expect(layers[0]?.style.bottom).toBe("0px")
    expect(layers[0]?.style.top).toBeUndefined()
    expect(layers[0]?.style.height).toBe("112px")
    expect(layers[0]?.style.maskImage).toContain("to top, black 0.0%")
    expect(layers.at(-1)?.style.maskImage).toContain("transparent 100.0%")
    expect(parseBlurPx(layers[0]?.style.backdropFilter as string)).toBeCloseTo(4.5, 2)
  })

  it("builds a smooth 12-stop eased oklab scrim tapering to transparent 100%", () => {
    const topScrim = buildEasedScrimGradient("top", 86, 2.65)
    expect(topScrim).toContain("linear-gradient(to bottom,")
    expect(topScrim).toContain("86.0%, transparent) 0%")
    expect(topScrim).toContain("transparent 100%")
    expect(topScrim.split(",").length).toBeGreaterThanOrEqual(12)
  })
})
