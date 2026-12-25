import { describe, expect, it } from "vitest"

import {
  calibrateMorphBottomPin,
  shouldAnimateMobilePickerMorph,
} from "@/components/conversation/config-pickers"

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
