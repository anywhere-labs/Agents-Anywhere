import { describe, expect, it } from "vitest"

import {
  DSH_DOWNLOAD_MAC_URL,
  DSH_DOWNLOAD_WINDOWS_URL,
  DSH_WEBSITE_URL,
  resolveDshDownloadUrl,
} from "@/lib/workbench/dsh-download"
import {
  buildDisableAllHintsPatch,
  buildDismissHintPatch,
  getEligibleHints,
  GITHUB_STAR_MIN_CONVERSATIONS,
  selectActiveHint,
  WORKBENCH_HINTS,
} from "@/lib/workbench/hints"

describe("WorkbenchHint auto-rotation, Got it, and first-close dialog rules", () => {
  it("rotates cleanly through all eligible hints on every visit and wraps around", () => {
    const base = {
      showHints: true,
      suppressed: false,
      dismissedHints: [] as string[],
      desktopMode: true,
      localDeviceId: "dev_local",
      signedIn: false,
      conversationCount: 0,
    }
    const eligible = getEligibleHints(base)
    expect(eligible.length).toBeGreaterThanOrEqual(8)

    const seen: string[] = []
    let lastShown: string | undefined
    for (let i = 0; i < eligible.length; i += 1) {
      const next = selectActiveHint({ ...base, lastHintShownId: lastShown })
      expect(next).not.toBeNull()
      seen.push(next!.id)
      lastShown = next!.id
    }
    expect(seen).toEqual(eligible.map((h) => h.id))

    // Wraps back to the first eligible hint on the next visit
    expect(selectActiveHint({ ...base, lastHintShownId: lastShown })?.id).toBe(eligible[0]!.id)
  })

  it("permanently dismisses a single hint via Got it or first-close choice, or disables all tips on device", () => {
    const gotItPatch = buildDismissHintPatch([], "mention-at")
    expect(gotItPatch).toEqual({ dismissedHints: ["mention-at"] })
    expect(gotItPatch.hintDismissPrompted).toBeUndefined()

    const firstCloseSingle = buildDismissHintPatch(gotItPatch.dismissedHints, "preview-cmdk", {
      markPrompted: true,
    })
    expect(firstCloseSingle).toEqual({
      dismissedHints: ["mention-at", "preview-cmdk"],
      hintDismissPrompted: true,
    })

    // Next visit skips both dismissed tips and immediately rotates to the next eligible tip (no 24h blackout)
    const next = selectActiveHint({
      showHints: true,
      suppressed: false,
      dismissedHints: firstCloseSingle.dismissedHints,
      lastHintShownId: "preview-cmdk",
      desktopMode: true,
      localDeviceId: "dev_local",
      signedIn: true,
      conversationCount: 0,
    })
    expect(next?.id).toBe("local-direct")

    // Choosing "Don't show on this device" sets showHints=false and marks prompted
    const disableAll = buildDisableAllHintsPatch()
    expect(disableAll).toEqual({ showHints: false, hintDismissPrompted: true })
    expect(
      selectActiveHint({
        showHints: disableAll.showHints,
        suppressed: false,
        dismissedHints: [],
        desktopMode: true,
        localDeviceId: "dev_local",
        signedIn: false,
        conversationCount: 10,
      })
    ).toBeNull()
  })

  it("gates local-direct, mobile-continuity, and github-star to their intended environments", () => {
    // Web (non-desktop): no local-direct, no mobile-continuity
    const webEligible = getEligibleHints({
      showHints: true,
      suppressed: false,
      dismissedHints: [],
      desktopMode: false,
      localDeviceId: null,
      signedIn: true,
      conversationCount: 0,
    }).map((h) => h.id)
    expect(webEligible).not.toContain("local-direct")
    expect(webEligible).not.toContain("mobile-continuity")
    expect(webEligible).not.toContain("github-star")

    // Unsigned-in desktop with localDeviceId gets both local-direct & mobile-continuity
    const offlineDesktop = getEligibleHints({
      showHints: true,
      suppressed: false,
      dismissedHints: [],
      desktopMode: true,
      localDeviceId: "dev_local",
      signedIn: false,
      conversationCount: 2,
    }).map((h) => h.id)
    expect(offlineDesktop).toContain("local-direct")
    expect(offlineDesktop).toContain("mobile-continuity")
    expect(offlineDesktop).not.toContain("github-star")

    // Signed-in desktop with >= 5 conversations gets github-star (with dismissOnAction) and skips mobile-continuity
    const matureDesktop = getEligibleHints({
      showHints: true,
      suppressed: false,
      dismissedHints: [],
      desktopMode: true,
      localDeviceId: "dev_local",
      signedIn: true,
      conversationCount: GITHUB_STAR_MIN_CONVERSATIONS,
    })
    const ids = matureDesktop.map((h) => h.id)
    expect(ids).toContain("local-direct")
    expect(ids).not.toContain("mobile-continuity")
    expect(ids).toContain("github-star")
    expect(WORKBENCH_HINTS.find((h) => h.id === "github-star")?.dismissOnAction).toBe(true)
  })

  it("returns null immediately when showHints is false or suppressed is true", () => {
    expect(
      selectActiveHint({
        showHints: false,
        suppressed: false,
        dismissedHints: [],
        desktopMode: true,
        localDeviceId: "dev_local",
        signedIn: false,
        conversationCount: 10,
      })
    ).toBeNull()
    expect(
      selectActiveHint({
        showHints: true,
        suppressed: true,
        dismissedHints: [],
        desktopMode: true,
        localDeviceId: "dev_local",
        signedIn: false,
        conversationCount: 10,
      })
    ).toBeNull()
  })
})

describe("DSH download URL resolution", () => {
  it("resolves official DSH website URL across all operating systems", () => {
    expect(DSH_DOWNLOAD_MAC_URL).toContain("dshdesktop.cn")
    expect(DSH_DOWNLOAD_WINDOWS_URL).toContain("dshdesktop.cn")
    expect(resolveDshDownloadUrl("darwin")).toBe(DSH_WEBSITE_URL)
    expect(resolveDshDownloadUrl("macOS 15")).toBe(DSH_WEBSITE_URL)
    expect(resolveDshDownloadUrl("win32")).toBe(DSH_WEBSITE_URL)
    expect(resolveDshDownloadUrl("Windows_NT")).toBe(DSH_WEBSITE_URL)
    expect(resolveDshDownloadUrl("linux")).toBe(DSH_WEBSITE_URL)
  })
})
