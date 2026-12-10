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

  it("defines welcome, device identity (name + color), agent setup, account sign-in, and complete steps with full i18n", () => {
    expect(ONBOARDING_STEPS.map((s) => s.id)).toEqual(["welcome", "identity", "device", "account", "complete"])
    for (const step of ONBOARDING_STEPS) {
      expect(messages.en[step.labelKey]).toBeTruthy()
      expect(messages["zh-CN"][step.labelKey]).toBeTruthy()
    }
  })

  it("matches sidebar wordmark placement/size and omits welcome agent list, step-1 preview, and connected text pill", () => {
    const onboardingSrc = fs.readFileSync(path.join(ROOT, "components/workbench/onboarding-dialog.tsx"), "utf8")
    expect(onboardingSrc).toContain("desktop-mac-sidebar-header")
    expect(onboardingSrc).not.toContain("desktop-mac-standalone-header")
    expect(onboardingSrc).toContain('<BrandWordmark size="sm"')
    expect(onboardingSrc).not.toContain("agent-list")
    expect(onboardingSrc).not.toContain("onboarding.identityPreviewLabel")
    expect(onboardingSrc).not.toContain("onboarding.step2Connected")
    expect(onboardingSrc).toContain('data-slot="onboarding-signed-in-check"')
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

    const ctxSrc = fs.readFileSync(path.join(ROOT, "lib/state/workbench-context.tsx"), "utf8")
    expect(ctxSrc).not.toContain('desktopStatusDeviceName || "This Computer"')
  })
})
