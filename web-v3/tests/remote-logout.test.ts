import { describe, expect, it } from "vitest"

import { evaluateRemoteLogoutSeq } from "@/lib/platform/remote-logout"
import { en } from "@/lib/locales/en"
import { enV3 } from "@/lib/locales/en-v3"
import { enWorkbench } from "@/lib/locales/en-workbench"
import { zhCN } from "@/lib/locales/zh-CN"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import { zhCNWorkbench } from "@/lib/locales/zh-CN-workbench"

describe("remote device sign-out (在此设备上登出)", () => {
  it("ignores initial zero, older connectors, and already-handled sequences", () => {
    expect(evaluateRemoteLogoutSeq({ seq: 0, loggedIn: false, lastHandledSeq: 0 })).toEqual({
      shouldPromptSignIn: false,
      nextStoredSeq: 0,
    })
    expect(evaluateRemoteLogoutSeq({ seq: undefined, loggedIn: false, lastHandledSeq: 0 })).toEqual({
      shouldPromptSignIn: false,
      nextStoredSeq: 0,
    })
    expect(evaluateRemoteLogoutSeq({ seq: 2, loggedIn: false, lastHandledSeq: 2 })).toEqual({
      shouldPromptSignIn: false,
      nextStoredSeq: 2,
    })
    expect(evaluateRemoteLogoutSeq({ seq: 1, loggedIn: false, lastHandledSeq: 3 })).toEqual({
      shouldPromptSignIn: false,
      nextStoredSeq: 3,
    })
  })

  it("prompts once when remote_logout_seq advances while signed out", () => {
    const first = evaluateRemoteLogoutSeq({ seq: 1, loggedIn: false, lastHandledSeq: 0 })
    expect(first).toEqual({ shouldPromptSignIn: true, nextStoredSeq: 1 })

    const repeat = evaluateRemoteLogoutSeq({ seq: 1, loggedIn: false, lastHandledSeq: first.nextStoredSeq })
    expect(repeat).toEqual({ shouldPromptSignIn: false, nextStoredSeq: 1 })

    const second = evaluateRemoteLogoutSeq({ seq: 2, loggedIn: false, lastHandledSeq: repeat.nextStoredSeq })
    expect(second).toEqual({ shouldPromptSignIn: true, nextStoredSeq: 2 })
  })

  it("advances watermark without prompting if the user already signed back in", () => {
    expect(evaluateRemoteLogoutSeq({ seq: 2, loggedIn: true, lastHandledSeq: 0 })).toEqual({
      shouldPromptSignIn: false,
      nextStoredSeq: 2,
    })
  })

  it("uses consistent '在此设备上登出' / 'Sign out on this device' copy across locales", () => {
    expect(zhCNWorkbench["device.delete"]).toBe("在此设备上登出")
    expect(zhCNWorkbench["device.signOutConfirm"]).toBe("登出")
    expect(zhCNV3["desktop.unbindDevice"]).toBe("在此设备上登出")
    expect(zhCN["devices.deleteConfirmTitle"]).toContain("登出")
    expect(zhCN["devices.deleteConfirmDesc"]).toContain("离线模式")

    expect(enWorkbench["device.delete"]).toBe("Sign out on this device")
    expect(enWorkbench["device.signOutConfirm"]).toBe("Sign out")
    expect(enV3["desktop.unbindDevice"]).toBe("Sign out on this device")
    expect(en["devices.deleteConfirmTitle"]).toMatch(/Sign out/i)
    expect(en["devices.deleteConfirmDesc"]).toMatch(/offline mode/i)
  })
})
