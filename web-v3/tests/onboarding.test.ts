import { beforeEach, describe, expect, it } from "vitest"

import {
  ONBOARDING_FEATURES,
  ONBOARDING_STORAGE_KEY,
  hasSeenOnboarding,
  markOnboardingSeen,
} from "@/components/workbench/onboarding-dialog"
import { messages } from "@/lib/i18n"

describe("onboarding welcome dialog", () => {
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

  it("defines concise features with complete en and zh-CN translations", () => {
    expect(ONBOARDING_FEATURES).toHaveLength(3)
    for (const feat of ONBOARDING_FEATURES) {
      expect(messages.en[feat.titleKey]).toBeTruthy()
      expect(messages["zh-CN"][feat.titleKey]).toBeTruthy()
      expect(messages.en[feat.descKey]).toBeTruthy()
      expect(messages["zh-CN"][feat.descKey]).toBeTruthy()
    }
  })
})
