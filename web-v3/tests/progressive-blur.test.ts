import { describe, expect, it } from "vitest"

import { buildProgressiveBlurLayers } from "@/components/ui/progressive-blur"

function parseBlurPx(value: string | undefined): number {
  const match = value?.match(/blur\(([0-9.]+)px\)/)
  return match ? Number(match[1]) : NaN
}

describe("buildProgressiveBlurLayers", () => {
  it("produces monotonically attenuating top blur layers with feathered masks", () => {
    const layers = buildProgressiveBlurLayers({
      height: 72,
      layerCount: 9,
      maxBlur: 12,
      minBlur: 0,
      overlap: 10,
      gamma: 1.85,
      direction: "top",
    })

    expect(layers).toHaveLength(9)
    expect(layers[0]?.style.top).toBe("0px")
    expect(layers[0]?.style.bottom).toBeUndefined()
    expect(layers[0]?.style.maskImage).toContain("to bottom, black 0%")
    expect(layers.at(-1)?.style.maskImage).toContain("to bottom, transparent 0%")

    const blurs = layers.map((layer) => parseBlurPx(layer.style.backdropFilter as string))
    expect(blurs[0]).toBe(12)
    for (let i = 1; i < blurs.length; i += 1) {
      expect(blurs[i]).toBeLessThan(blurs[i - 1]!)
      expect(blurs[i]).toBeGreaterThan(0)
    }
    for (const layer of layers) {
      expect(layer.style.backdropFilter).toBe(layer.style.WebkitBackdropFilter)
      expect(layer.style.maskImage).toBe(layer.style.WebkitMaskImage)
      expect(Number.parseInt(String(layer.style.height), 10)).toBeGreaterThan(0)
    }
  })

  it("anchors bottom blur layers to the bottom edge with upward masks", () => {
    const layers = buildProgressiveBlurLayers({
      height: 72,
      layerCount: 7,
      maxBlur: 8,
      minBlur: 0,
      overlap: 8,
      gamma: 1.85,
      direction: "bottom",
    })

    expect(layers).toHaveLength(7)
    expect(layers[0]?.style.bottom).toBe("0px")
    expect(layers[0]?.style.top).toBeUndefined()
    expect(layers[0]?.style.maskImage).toContain("to top, black 0%")
    expect(layers.at(-1)?.style.maskImage).toContain("to top, transparent 0%")
    expect(parseBlurPx(layers[0]?.style.backdropFilter as string)).toBe(8)
  })
})
