import { beforeEach, describe, expect, it } from "vitest"

import {
  ONBOARDING_AGENTS,
  ONBOARDING_STEPS,
  ONBOARDING_STORAGE_KEY,
  hasSeenOnboarding,
  markOnboardingSeen,
} from "@/components/workbench/onboarding-dialog"
import { messages } from "@/lib/i18n"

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
    expect(ONBOARDING_AGENTS.length).toBeGreaterThanOrEqual(4)
    for (const step of ONBOARDING_STEPS) {
      expect(messages.en[step.labelKey]).toBeTruthy()
      expect(messages["zh-CN"][step.labelKey]).toBeTruthy()
    }
  })
})
