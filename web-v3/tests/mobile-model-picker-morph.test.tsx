import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import {
  calibrateMorphBottomPin,
  shouldAnimateMobilePickerMorph,
} from "@/components/conversation/config-pickers"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("mobile model picker height morph helpers", () => {
  it("animates when height delta is at least 2px and reduced motion is off", () => {
    expect(shouldAnimateMobilePickerMorph(82, 413, false)).toBe(true)
    expect(shouldAnimateMobilePickerMorph(413, 82, false)).toBe(true)
    expect(shouldAnimateMobilePickerMorph(100, 102, false)).toBe(true)
  })

  it("skips animation when reduced motion is preferred, source height is missing, or delta is negligible", () => {
    expect(shouldAnimateMobilePickerMorph(82, 413, true)).toBe(false)
    expect(shouldAnimateMobilePickerMorph(null, 413, false)).toBe(false)
    expect(shouldAnimateMobilePickerMorph(100, 101.5, false)).toBe(false)
  })

  it("self-calibrates bottom and left pins when viewport chrome offsets the fixed positioner", () => {
    // No offset: stays untouched
    expect(
      calibrateMorphBottomPin({
        initLeft: 29,
        initBottom: 65,
        targetLeft: 29,
        targetBottom: 779,
        actualLeft: 29.1,
        actualBottom: 778.9,
      })
    ).toEqual({ left: 29, bottom: 65, adjusted: false })

    // Fixed positioner landed 20px too low (actualBottom=799 vs targetBottom=779) and 6px too far right:
    // bottom must increase by +20 (moving card upward), left must decrease by -6.
    expect(
      calibrateMorphBottomPin({
        initLeft: 29,
        initBottom: 65,
        targetLeft: 29,
        targetBottom: 779,
        actualLeft: 35,
        actualBottom: 799,
      })
    ).toEqual({ left: 23, bottom: 85, adjusted: true })
  })
})

describe("mobile model picker morph CSS & wiring contracts", () => {
  it("pins top-anchored positioners to bottom while morphing and honors prefers-reduced-motion", () => {
    const css = fs.readFileSync(path.join(ROOT, "app/globals.css"), "utf8")
    expect(css).toContain('[data-aa-morph-anchor="top"]')
    expect(css).toContain("bottom: var(--aa-morph-bottom) !important")
    expect(css).toContain("top: auto !important")
    expect(css).toContain("transform: none !important")
    expect(css).toContain("@keyframes aa-picker-slide-forward")
    expect(css).toContain("@keyframes aa-picker-slide-back")
    expect(css).toContain(".aa-picker-view-forward")
    expect(css).toContain(".aa-picker-view-back")
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.aa-picker-view-forward[\s\S]*?animation:\s*none/
    )
  })

  it("applies directional transition classes to mobile root and subview containers", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/conversation/config-pickers.tsx"), "utf8")
    expect(src).toContain('data-slot="picker-mobile-subview"')
    expect(src).toContain('data-slot="picker-mobile-root"')
    expect(src).toContain("aa-picker-view-forward")
    expect(src).toContain("aa-picker-view-back")
    expect(src).toContain("aaMorphAnchor")
  })

  it("ignores portaled dropdown/submenu React click bubbling in composer and InputGroupAddon", () => {
    const composerSrc = fs.readFileSync(path.join(ROOT, "components/conversation/composer.tsx"), "utf8")
    const inputGroupSrc = fs.readFileSync(path.join(ROOT, "components/ui/input-group.tsx"), "utf8")
    expect(composerSrc).toContain("!e.currentTarget.contains(e.target as Node)")
    expect(inputGroupSrc).toContain("!e.currentTarget.contains(e.target as Node)")
  })
})
