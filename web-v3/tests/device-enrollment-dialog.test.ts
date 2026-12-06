import { describe, expect, it } from "vitest"

import { shouldShowDesktopEnrollmentDialog, type EnrollmentGateInput } from "@/components/desktop/device-enrollment-dialog"

function baseInput(overrides: Partial<EnrollmentGateInput> = {}): EnrollmentGateInput {
  return {
    suppressed: false,
    settingsLoaded: true,
    ownership: "managed",
    loggedIn: true,
    enrolled: false,
    profileKey: "prof_1",
    localOnlyProfiles: [],
    dismissedKey: null,
    ...overrides,
  }
}

describe("shouldShowDesktopEnrollmentDialog", () => {
  it("opens once signed in, managed or attached, unenrolled, and settings loaded", () => {
    expect(shouldShowDesktopEnrollmentDialog(baseInput())).toBe(true)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ ownership: "attached" }))).toBe(true)
  })

  it("stays closed while settings have not loaded yet or another modal suppresses it", () => {
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ settingsLoaded: false }))).toBe(false)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ suppressed: true }))).toBe(false)
  })

  it("stays closed when offline, already enrolled, or connector not running", () => {
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ loggedIn: false }))).toBe(false)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ enrolled: true }))).toBe(false)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ ownership: "starting" }))).toBe(false)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ ownership: "stopped" }))).toBe(false)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ ownership: "conflict" }))).toBe(false)
  })

  it("honors persisted local-only profiles and in-session dismissals per account", () => {
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ localOnlyProfiles: ["prof_1"] }))).toBe(false)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ localOnlyProfiles: ["prof_other"] }))).toBe(true)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ dismissedKey: "prof_1" }))).toBe(false)
    expect(shouldShowDesktopEnrollmentDialog(baseInput({ dismissedKey: "prof_other" }))).toBe(true)
  })
})
