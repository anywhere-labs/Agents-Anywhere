import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import {
  DSH_DOWNLOAD_MAC_URL,
  DSH_DOWNLOAD_WINDOWS_URL,
  DSH_WEBSITE_URL,
  resolveDshDownloadUrl,
} from "@/lib/workbench/dsh-download"
import {
  buildDismissHintPatch,
  GITHUB_STAR_MIN_CONVERSATIONS,
  HINT_COOLDOWN_MS,
  selectActiveHint,
} from "@/lib/workbench/hints"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("WorkbenchHint progressive selection & anti-spam rules", () => {
  const baseNow = 1_800_000_000_000

  it("shows feature hints sequentially, respects permanent dismissal and 24h cooldown", () => {
    const first = selectActiveHint({
      showHints: true,
      suppressed: false,
      dismissedHints: [],
      desktopMode: true,
      signedIn: false,
      conversationCount: 0,
      now: baseNow,
    })
    expect(first?.id).toBe("mention-at")

    const patch = buildDismissHintPatch([], "mention-at", baseNow)
    expect(patch).toEqual({ dismissedHints: ["mention-at"], lastHintDismissedAt: baseNow })

    // Within 24h cooldown -> suppressed completely
    expect(
      selectActiveHint({
        showHints: true,
        suppressed: false,
        dismissedHints: patch.dismissedHints,
        lastHintDismissedAt: patch.lastHintDismissedAt,
        desktopMode: true,
        signedIn: false,
        conversationCount: 10,
        now: baseNow + HINT_COOLDOWN_MS - 1_000,
      })
    ).toBeNull()

    // After 24h cooldown -> advances to next eligible hint
    const second = selectActiveHint({
      showHints: true,
      suppressed: false,
      dismissedHints: patch.dismissedHints,
      lastHintDismissedAt: patch.lastHintDismissedAt,
      desktopMode: true,
      signedIn: false,
      conversationCount: 1,
      now: baseNow + HINT_COOLDOWN_MS + 1_000,
    })
    expect(second?.id).toBe("preview-cmdk")
  })

  it("gates mobile-continuity to unsigned-in Desktop and github-star to >= 5 conversations", () => {
    const dismissedCore = ["mention-at", "preview-cmdk"]

    // Signed-in desktop skips mobile-continuity; < 5 conversations skips github-star -> null
    expect(
      selectActiveHint({
        showHints: true,
        suppressed: false,
        dismissedHints: dismissedCore,
        desktopMode: true,
        signedIn: true,
        conversationCount: GITHUB_STAR_MIN_CONVERSATIONS - 1,
        now: baseNow,
      })
    ).toBeNull()

    // Unsigned-in desktop gets mobile-continuity
    expect(
      selectActiveHint({
        showHints: true,
        suppressed: false,
        dismissedHints: dismissedCore,
        desktopMode: true,
        signedIn: false,
        conversationCount: 2,
        now: baseNow,
      })?.id
    ).toBe("mobile-continuity")

    // Signed-in with >= 5 conversations gets GitHub Star prompt once
    const star = selectActiveHint({
      showHints: true,
      suppressed: false,
      dismissedHints: dismissedCore,
      desktopMode: true,
      signedIn: true,
      conversationCount: GITHUB_STAR_MIN_CONVERSATIONS,
      now: baseNow,
    })
    expect(star?.id).toBe("github-star")
    expect(star?.dismissOnAction).toBe(true)
  })

  it("returns null immediately when showHints is false or suppressed is true", () => {
    expect(
      selectActiveHint({
        showHints: false,
        suppressed: false,
        dismissedHints: [],
        desktopMode: true,
        signedIn: false,
        conversationCount: 10,
        now: baseNow,
      })
    ).toBeNull()
    expect(
      selectActiveHint({
        showHints: true,
        suppressed: true,
        dismissedHints: [],
        desktopMode: true,
        signedIn: false,
        conversationCount: 10,
        now: baseNow,
      })
    ).toBeNull()
  })
})

describe("Part 1 UI guardrails: /new zero-login-prompt, Device Agents auth badges, two-section AgentSignInDialog & DSH download", () => {
  it("resolves official DSH direct download URLs per OS", () => {
    expect(resolveDshDownloadUrl("darwin")).toBe(DSH_DOWNLOAD_MAC_URL)
    expect(resolveDshDownloadUrl("macOS 15")).toBe(DSH_DOWNLOAD_MAC_URL)
    expect(resolveDshDownloadUrl("win32")).toBe(DSH_DOWNLOAD_WINDOWS_URL)
    expect(resolveDshDownloadUrl("Windows_NT")).toBe(DSH_DOWNLOAD_WINDOWS_URL)
    expect(resolveDshDownloadUrl("linux")).toBe(DSH_WEBSITE_URL)
  })

  it("keeps /new strictly free of agent login prompts and mounts bottom-centered WorkbenchHint", () => {
    const newConvSrc = fs.readFileSync(path.join(ROOT, "components/workbench/new-conversation.tsx"), "utf8")
    expect(newConvSrc).not.toContain("AgentSignInDialog")
    expect(newConvSrc).not.toContain("signInText")
    expect(newConvSrc).toContain('prep.reason !== "agent_auth_required"')
    expect(newConvSrc).toContain("<WorkbenchHint")
  })

  it("surfaces compact auth status solely on Device Agents page and uses two-section AgentSignInDialog", () => {
    const deviceAgentsSrc = fs.readFileSync(path.join(ROOT, "components/workbench/device-agents.tsx"), "utf8")
    expect(deviceAgentsSrc).toContain("getAgentAuthStatus")
    expect(deviceAgentsSrc).toContain('data-slot="agent-auth-dot"')
    expect(deviceAgentsSrc).toContain('t("device.agentAuthConfigureAction")')
    expect(deviceAgentsSrc).not.toContain("ring-warning/30")
    expect(deviceAgentsSrc).toContain("<AgentSignInDialog")

    const signInSrc = fs.readFileSync(path.join(ROOT, "components/workbench/agent-sign-in-dialog.tsx"), "utf8")
    expect(signInSrc).toContain('t("agentSignIn.sectionCli")')
    expect(signInSrc).toContain('t("agentSignIn.sectionCredentials")')
    expect(signInSrc).toContain('t("agentSignIn.tokensTitle")')
    expect(signInSrc).toContain('t("agentSignIn.manageCredentialsTitle")')
    expect(signInSrc).toContain('openSettings("providers")')
  })
})
