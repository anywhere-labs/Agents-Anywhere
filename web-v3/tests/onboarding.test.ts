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
    // Welcome slide showcases Mac desktop preview; Slide 1 uses borderless layout & in-page full DeviceAgents modal
    expect(onboardingSrc).toContain('src="/onboarding/mac-preview.webp"')
    expect(onboardingSrc).toContain("onboarding-panel-plain")
    expect(onboardingSrc).not.toContain("onboarding-panel-card")
    expect(onboardingSrc).not.toContain('t("onboarding.curatedHeading")')
    expect(onboardingSrc).toContain("<DeviceAgents")
    expect(onboardingSrc).toContain('data-slot="onboarding-manage-all-agents"')
    expect(onboardingSrc).not.toContain("router.push(deviceHref")
    expect(fs.existsSync(path.join(ROOT, "public/onboarding/mac-preview.webp"))).toBe(true)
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
})
