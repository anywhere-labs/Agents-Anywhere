// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { InstallProgressBar, InstallStageText } from "@/components/workbench/install-progress-bar"
import {
  ONBOARDING_STEPS,
  ONBOARDING_STORAGE_KEY,
  hasSeenOnboarding,
  markOnboardingSeen,
} from "@/components/workbench/onboarding-dialog"
import { setLocale } from "@/components/i18n-provider"
import { messages } from "@/lib/i18n"
import {
  isPlaceholderDeviceName,
  resolveSuggestedDeviceName,
  stripLocalHostnameSuffix,
} from "@/lib/workbench/device-name"

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe("v2-style onboarding flow & device naming", () => {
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
    expect(messages["zh-CN"]["onboarding.welcomeDesc"]).not.toContain("无需注册")
    expect(messages["zh-CN"]["onboarding.completeTitle"]).toBe("一切就绪，\n开始使用吧")
    expect(messages.en["onboarding.completeTitle"]).toBe("All set.\nReady to start.")
    expect(messages["zh-CN"]["onboarding.openFullAgentsPage"]).toBe("显示更多 Agent")
    expect(messages.en["onboarding.openFullAgentsPage"]).toBe("Show more agents")
    expect(messages["zh-CN"]["onboarding.moreAgentsTitle"]).toBe("更多 Agent")
    expect(messages.en["onboarding.moreAgentsTitle"]).toBe("More agents")
    expect(messages["zh-CN"]["install.backgroundSafeHint"]).toContain("关闭此窗口不会中断")
    expect(messages.en["install.backgroundSafeHint"]).toContain("Closing this window won't interrupt it")
    expect(messages["zh-CN"]["install.onboardingBackgroundSafeHint"]).toContain("后台继续")
    expect(messages.en["install.onboardingBackgroundSafeHint"]).toContain("continues in the background")
  })

  it("prefills onboarding device naming from real OS name (never 'This Computer')", () => {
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
  })

  it("renders native <progress> bar for determinate and indeterminate installation states plus live stage status", () => {
    setLocale("en")
    const { rerender } = render(
      <div>
        <InstallProgressBar value={null} ariaLabel="Installing Claude Code" />
        <InstallStageText stage="downloading" />
      </div>
    )
    const bar = screen.getByRole("progressbar", { name: "Installing Claude Code" })
    expect(bar.tagName).toBe("PROGRESS")
    expect(bar.getAttribute("data-slot")).toBe("install-progress")
    expect(bar.getAttribute("data-state")).toBe("indeterminate")
    expect(bar.getAttribute("value")).toBeNull()
    expect(screen.getByRole("status").textContent).toBe(messages.en["install.stage.downloading"])

    rerender(
      <div>
        <InstallProgressBar value={140} ariaLabel="Installing Claude Code" size="sm" />
        <InstallStageText stage="verifying" />
      </div>
    )
    expect(bar.getAttribute("data-state")).toBe("determinate")
    expect(bar.getAttribute("value")).toBe("100")
    expect(screen.getByRole("status").textContent).toBe(messages.en["install.stage.verifying"])
  })
})
