import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { beforeEach, describe, expect, it } from "vitest"

import {
  ONBOARDING_STEPS,
  ONBOARDING_STORAGE_KEY,
  hasSeenOnboarding,
  markOnboardingSeen,
} from "@/components/workbench/onboarding-dialog"
import { revealEnd } from "@/components/onboarding/reveal-text"
import { messages } from "@/lib/i18n"
import {
  isPlaceholderDeviceName,
  resolveSuggestedDeviceName,
  stripLocalHostnameSuffix,
} from "@/lib/workbench/device-name"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("v2-style onboarding flow", () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v)
          },
          removeItem: (k: string) => {
            store.delete(k)
          },
        },
      },
    })
  })

  it("tracks first-run seen state via localStorage", () => {
    expect(hasSeenOnboarding()).toBe(false)
    markOnboardingSeen()
    expect(hasSeenOnboarding()).toBe(true)
    expect(window.localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("1")
  })

  it("defines System Setup 5-step flow (welcome → agents → account → identity → complete) with full bilingual i18n", () => {
    expect(ONBOARDING_STEPS.map((s) => s.id)).toEqual(["welcome", "agents", "account", "identity", "complete"])
    for (const step of ONBOARDING_STEPS) {
      expect(messages.en[step.labelKey]).toBeTruthy()
      expect(messages["zh-CN"][step.labelKey]).toBeTruthy()
    }
    // Slide 1 welcome copy must not mention "无需注册账号"
    expect(messages["zh-CN"]["onboarding.welcomeDesc"]).not.toContain("无需注册")
    expect(messages["zh-CN"]["onboarding.completeTitle"]).toBe("一切就绪，\n开始使用吧")
    expect(messages.en["onboarding.completeTitle"]).toBe("All set.\nReady to start.")
  })

  it("uses unified top backAction, 0ms pre-scan, curated 4 agents, single-button SignInDialog trigger, and bilingual complete title", () => {
    const onboardingSrc = fs.readFileSync(path.join(ROOT, "components/workbench/onboarding-dialog.tsx"), "utf8")
    expect(onboardingSrc).toContain("desktop-mac-sidebar-header")
    expect(onboardingSrc).not.toContain("desktop-mac-standalone-header")
    expect(onboardingSrc).toContain('<BrandWordmark size="sm"')
    expect(onboardingSrc).toContain("shown: Boolean(tunnelDevice)")
    expect(onboardingSrc).toContain('["claude", "codex", "dsh", "antigravity"]')
    expect(onboardingSrc).toContain("onRequestSignIn?.()")
    expect(onboardingSrc).not.toContain("SignInFlowBody")
    expect(onboardingSrc).not.toContain("You are\\nall set.")
    expect(onboardingSrc).not.toContain("englishTitle")
    expect(onboardingSrc).toContain('t("onboarding.completeTitle")')
    expect(onboardingSrc).toContain("backAction={renderBackButton(")
    expect(onboardingSrc).toContain('data-slot="onboarding-signed-in-check"')
    // Welcome slide hides the top-left brand wordmark (rendered inside the hero title instead)
    // and showcases the right-bleed Mac + foreground Duo device previews.
    expect(onboardingSrc).toContain('{page > 0 ? <BrandWordmark size="sm"')
    expect(onboardingSrc).toContain('title={t("onboarding.welcomeHeading")}')
    expect(onboardingSrc).toContain('titleBrand={<BrandWordmark className="onboarding-welcome-wordmark')
    expect(onboardingSrc).toContain('src="/onboarding/mac-preview.webp"')
    expect(onboardingSrc).toContain('src="/onboarding/duo-preview.webp"')
    expect(onboardingSrc).toContain("onboarding-panel-plain")
    expect(onboardingSrc).not.toContain("onboarding-panel-card")
    expect(onboardingSrc).not.toContain('t("onboarding.curatedHeading")')
    expect(onboardingSrc).toContain("<DeviceAgents")
    expect(onboardingSrc).toContain('data-slot="onboarding-manage-all-agents"')
    expect(onboardingSrc).not.toContain("router.push(deviceHref")
    expect(fs.existsSync(path.join(ROOT, "public/onboarding/mac-preview.webp"))).toBe(true)
    expect(fs.existsSync(path.join(ROOT, "public/onboarding/duo-preview.webp"))).toBe(true)
  })

  it("prefills onboarding device naming from real OS name (never 'This Computer') and persists it on save", () => {
    expect(isPlaceholderDeviceName("This Computer")).toBe(true)
    expect(isPlaceholderDeviceName("这台电脑")).toBe(true)
    expect(isPlaceholderDeviceName("HUAWEI-MateBook-Pro")).toBe(false)
    expect(stripLocalHostnameSuffix("MacBook-Pro.local")).toBe("MacBook-Pro")

    expect(
      resolveSuggestedDeviceName({
        persistedName: null,
        statusDeviceName: "HUAWEI-MateBook-Pro",
        hostname: "HUAWEI-MateBook-Pro",
        fallbackDeviceName: "This Computer",
      })
    ).toBe("HUAWEI-MateBook-Pro")

    expect(
      resolveSuggestedDeviceName({
        persistedName: "This Computer",
        statusDeviceName: null,
        hostname: "Work-Mac.local",
        fallbackDeviceName: "This Computer",
      })
    ).toBe("Work-Mac")

    expect(
      resolveSuggestedDeviceName({
        persistedName: null,
        statusDeviceName: null,
        hostname: null,
        fallbackDeviceName: "This Computer",
      })
    ).toBe("")

    const onboardingSrc = fs.readFileSync(path.join(ROOT, "components/workbench/onboarding-dialog.tsx"), "utf8")
    expect(onboardingSrc).toContain("commitIdentity({ forceName: true, forceColor: true })")
    // Continuing offline still goes through Step 3 (Set up this device) so device name & color are always configured.
    const continueOfflineIdx = onboardingSrc.indexOf('t("onboarding.continueOffline")')
    expect(continueOfflineIdx).toBeGreaterThan(-1)
    const continueOfflineBlock = onboardingSrc.slice(Math.max(0, continueOfflineIdx - 220), continueOfflineIdx)
    expect(continueOfflineBlock).toContain("setEnteredIdentityStep(true)")
    expect(continueOfflineBlock).toContain("void navigate(3)")

    const ctxSrc = fs.readFileSync(path.join(ROOT, "lib/state/workbench-context.tsx"), "utf8")
    expect(ctxSrc).not.toContain('desktopStatusDeviceName || "This Computer"')
  })

  it("opens 'Show more agents' as a secondary modal without closing onboarding or skipping remaining steps", () => {
    expect(messages["zh-CN"]["onboarding.openFullAgentsPage"]).toBe("显示更多 Agent")
    expect(messages.en["onboarding.openFullAgentsPage"]).toBe("Show more agents")
    expect(messages["zh-CN"]["onboarding.moreAgentsTitle"]).toBe("更多 Agent")
    expect(messages.en["onboarding.moreAgentsTitle"]).toBe("More agents")

    const onboardingSrc = fs.readFileSync(path.join(ROOT, "components/workbench/onboarding-dialog.tsx"), "utf8")
    expect(onboardingSrc).toContain("openMoreAgentsModal")
    expect(onboardingSrc).toContain("setMoreAgentsOpen(true)")
    expect(onboardingSrc).toContain("data-onboarding-more-agents")
    expect(onboardingSrc).toContain("<DeviceAgents")
    expect(onboardingSrc).toContain("defaultUnfolded")
    expect(onboardingSrc).not.toContain("router.push(deviceHref")
    expect(onboardingSrc).not.toContain("const openFullAgentsPage")
    expect(onboardingSrc).toContain('data-slot="onboarding-install-progress"')
    expect(onboardingSrc).toContain('data-slot="onboarding-install-background-hint"')
  })

  it("shows a native <progress> bar and explicit background-safe close notice during agent installation", () => {
    expect(messages["zh-CN"]["install.backgroundSafeHint"]).toContain("关闭此窗口不会中断")
    expect(messages.en["install.backgroundSafeHint"]).toContain("Closing this window won't interrupt it")
    expect(messages["zh-CN"]["install.onboardingBackgroundSafeHint"]).toContain("后台继续")
    expect(messages.en["install.onboardingBackgroundSafeHint"]).toContain("continues in the background")

    const installDialogSrc = fs.readFileSync(path.join(ROOT, "components/workbench/agent-install-dialog.tsx"), "utf8")
    expect(installDialogSrc).toContain("<InstallProgressBar")
    expect(installDialogSrc).toContain('data-slot="install-progress-panel"')
    expect(installDialogSrc).toContain('data-slot="install-background-safe-hint"')
    expect(installDialogSrc).toContain('t("install.backgroundSafeHint")')

    const progressBarSrc = fs.readFileSync(path.join(ROOT, "components/workbench/install-progress-bar.tsx"), "utf8")
    expect(progressBarSrc).toContain("<progress")
    expect(progressBarSrc).toContain('data-slot="install-progress"')

    const globalsCss = fs.readFileSync(path.join(ROOT, "app/globals.css"), "utf8")
    expect(globalsCss).toContain("progress.aa-install-progress")
    expect(globalsCss).toContain("container-type: inline-size;")
    expect(globalsCss).toContain("prefers-reduced-motion: reduce")
  })

  it("keeps RevealText phrase groups inline and wrappable across every onboarding slide", () => {
    const onboardingCss = fs.readFileSync(path.join(ROOT, "components/onboarding/onboarding.css"), "utf8")
    const revealTextSrc = fs.readFileSync(path.join(ROOT, "components/onboarding/reveal-text.tsx"), "utf8")

    // `.reveal-group` must stay inline with normal wrapping so long punctuation-free clauses
    // (e.g. English `onboarding.identityDesc` / `onboarding.step2Desc`) wrap cleanly inside
    // two-column grid tracks without colliding with the right panel or indenting wrapped lines.
    const revealGroupMatch = onboardingCss.match(/^\s*\.reveal-group\s*\{[^}]+\}/m)
    expect(revealGroupMatch).not.toBeNull()
    expect(revealGroupMatch![0]).toContain("display: inline;")
    expect(revealGroupMatch![0]).toContain("white-space: normal;")
    expect(revealGroupMatch![0]).toContain("overflow-wrap: break-word;")
    expect(revealGroupMatch![0]).not.toMatch(/display:\s*inline-block/)
    expect(revealGroupMatch![0]).not.toMatch(/white-space:\s*pre\b/)

    // Stale per-slide wrapping band-aid (`[data-slide="device"]`) should not remain.
    expect(onboardingCss).not.toContain('[data-slide="device"]')

    // Flex/grid ancestors of slide copy must allow shrinking below intrinsic content width.
    const slidePageMatch = onboardingCss.match(/^\s*\.slide-page\s*\{[^}]+\}/m)
    expect(slidePageMatch).not.toBeNull()
    expect(slidePageMatch![0]).toContain("min-width: 0;")

    const slideCopyMatch = onboardingCss.match(/^\s*\.slide-copy\s*\{[^}]+\}/m)
    expect(slideCopyMatch).not.toBeNull()
    expect(slideCopyMatch![0]).toContain("min-width: 0;")

    // Explicit line breaks stay preserved via `<br />` rather than `white-space: pre`.
    expect(revealTextSrc).toContain('if (group === "\\n") return <br key={position} />')
    expect(revealEnd(messages.en["onboarding.identityDesc"], 120)).toBeGreaterThan(520)
    expect(revealEnd(messages["zh-CN"]["onboarding.identityDesc"], 120)).toBeGreaterThan(520)
  })
})
